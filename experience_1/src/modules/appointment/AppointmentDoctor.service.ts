import { QueryTypes } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { AvailabilityService } from "../availability/Availability.service";
import { clampLimit, decodeCursor, encodeCursor, keysetPredicate, orderBy, SortColumn } from "../consultants/Consultants.service";
import { DoctorDirectoryService } from "../consultants/DoctorDirectory.service";
import { Appointment } from "./Appointment.model";
import { recordAppointmentEvent } from "./AppointmentEvents";
import { AppointmentRefundService } from "./AppointmentRefund.service";
import { DoctorEarningsService } from "../finances/DoctorEarnings.service";
import { decideRefund, doctorResponseDeadline } from "./AppointmentPolicy";
import { DEFAULT_TIMEZONE, addMinutes, parseInstant, parseLocalDate, parseLocalMonth, localToInstant } from "./appointment-time";

const db = () => Appointment.sequelize!;
const cfg = () => applicationConfig.appointments!;
const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });
const pgCode = (error: any): string | undefined => error?.parent?.code || error?.original?.code || error?.code;
const pgConstraint = (error: any): string | undefined => error?.parent?.constraint || error?.original?.constraint || error?.constraint;

/**
 * A short, stable code for a patient (the "Patient ID" on the doctor's screen) made from the account number. Multiplying by a number that
 * shares no factor with the alphabet size is a one-to-one mapping, so two patients never get the same code and nothing needs storing.
 */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_SPACE = CODE_ALPHABET.length ** 6;
const CODE_MULTIPLIER = 1103515245; // 31 is prime and does not divide this, so the mapping below is one-to-one
const mulMod = (a: number, b: number, m: number): number => (((a * (b >>> 15)) % m) * 32768 + a * (b & 32767)) % m;
export const patientCodeOf = (userId: number): string => {
	const size = CODE_ALPHABET.length;
	let value = mulMod(userId % CODE_SPACE, CODE_MULTIPLIER % CODE_SPACE, CODE_SPACE);
	let code = "";
	for (let index = 0; index < 6; index += 1) {
		code = CODE_ALPHABET[value % size] + code;
		value = Math.floor(value / size);
	}
	return code;
};

const DOCTOR_SELECT = `
	SELECT a.id, a.booking_code, a.status, a.appointment_booked_by, a.schedule_date, a.schedule_date::text AS schedule_date_raw, a.ends_at, a.duration_minutes,
	       a.consultation_type, a.patient_kind, a.patient_name, a.gender, a.age, a.symptoms, a.additional_info, a.rate_kobo, a.paid_at, a.paid_kobo,
	       a.accepted_at, a.cancel_reason_code, a.cancel_reason_note, a.cancelled_by, ct.name AS type_name,
	       coalesce(nullif(up.profile_image, ''), nullif(u.profile_picture, '')) AS patient_image
	  FROM appointments a
	  LEFT JOIN consultation_types ct ON ct.key = a.consultation_type
	  LEFT JOIN users u ON u.id = a.appointment_booked_by
	  LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by`;

const serializeForDoctor = (row: any, now: Date) => {
	const startsAt = row.schedule_date ? new Date(row.schedule_date) : null;
	const endsAt = row.ends_at ? new Date(row.ends_at) : null;
	const paidAt = row.paid_at ? new Date(row.paid_at) : null;
	return {
		id: Number(row.id),
		bookingCode: row.booking_code,
		status: row.status,
		patient: {
			patientId: row.appointment_booked_by ? patientCodeOf(Number(row.appointment_booked_by)) : null,
			name: row.patient_name,
			age: row.age,
			sex: row.gender,
			kind: row.patient_kind,
			profileImage: row.patient_image || null,
		},
		consultationType: { key: row.consultation_type, name: row.type_name || row.consultation_type },
		startsAt: startsAt ? startsAt.toISOString() : null,
		endsAt: endsAt ? endsAt.toISOString() : null,
		timezone: DEFAULT_TIMEZONE,
		durationMinutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
		symptoms: row.symptoms || [],
		additionalInfo: row.additional_info,
		rateKobo: row.rate_kobo === null ? null : Number(row.rate_kobo),
		paidAt: paidAt ? paidAt.toISOString() : null,
		// when a pending request will be declined automatically
		respondBy: row.status === "pending" && paidAt && startsAt ? doctorResponseDeadline(paidAt, startsAt).toISOString() : null,
		cancelledBy: row.cancelled_by,
		cancelReason: row.cancel_reason_note || row.cancel_reason_code,
		actions: startsAt
			? {
					canAccept: row.status === "pending" && startsAt > now,
					canDecline: row.status === "pending",
					canStart: row.status === "confirmed" && now.getTime() >= startsAt.getTime() - cfg().startEarlyMinutes * 60_000 && endsAt !== null && now < endsAt,
					canComplete: row.status === "in_progress" || (row.status === "confirmed" && now >= startsAt),
					canReschedule: (row.status === "pending" || row.status === "confirmed") && startsAt > now,
					canCancel: (row.status === "pending" || row.status === "confirmed") && startsAt > now,
			  }
			: null,
	};
};

const REQUEST_SORT: SortColumn[] = [
	{ column: "a.schedule_date", direction: "ASC", cast: "timestamptz", rowKey: "schedule_date_raw" },
	{ column: "a.id", direction: "ASC", cast: "int", rowKey: "id" },
];

const ACCEPTED_SORT_ASC: SortColumn[] = REQUEST_SORT;
const ACCEPTED_SORT_DESC: SortColumn[] = [
	{ column: "a.schedule_date", direction: "DESC", cast: "timestamptz", rowKey: "schedule_date_raw" },
	{ column: "a.id", direction: "DESC", cast: "int", rowKey: "id" },
];
// "accepted" = the doctor said yes. status picks which stage of that: still to happen (default), under way, finished, or all of them.
const ACCEPTED_STATUS: Record<string, string[]> = {
	confirmed: ["confirmed"],
	in_progress: ["checked_in", "in_progress"],
	completed: ["completed"],
	all: ["confirmed", "checked_in", "in_progress", "completed"],
};

export class AppointmentDoctorService {
	// ---------------------------------------------------------------------------------------------------------------- reading

	/** Paid requests the doctor has not answered yet, soonest first (the "Appointment Requests" screen). */
	static async requests(doctorId: number, query: Record<string, any>): Promise<ApiResponse> {
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { doctorId, limit: limit + 1 };
		const where = ["a.medic_id = :doctorId", "a.status = 'pending'", "a.schedule_date > now()"];
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, REQUEST_SORT);
			if (!values) return fail(400, "cursor is not valid for this list");
			where.push(keysetPredicate(REQUEST_SORT, values, replacements));
		}
		const rows = (await db().query(`${DOCTOR_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${orderBy(REQUEST_SORT)} LIMIT :limit`, { replacements, type: QueryTypes.SELECT })) as any[];
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		const now = new Date();
		return {
			status: true,
			code: 200,
			message: "Appointment requests retrieved successfully",
			data: {
				items: page.map((row) => serializeForDoctor(row, now)),
				nextCursor: hasMore && last ? encodeCursor(REQUEST_SORT.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null,
			},
		};
	}

	/** Appointments the doctor accepted, filtered by Lagos calendar day(s) and stage, with cursor paging. */
	static async accepted(doctorId: number, query: Record<string, any>): Promise<ApiResponse> {
		const limit = clampLimit(query.limit);
		const stage = query.status === undefined || query.status === "" ? "confirmed" : String(query.status);
		const statuses = ACCEPTED_STATUS[stage];
		if (!statuses) return fail(400, "status must be confirmed, in_progress, completed or all");
		const sort = query.order === "desc" ? ACCEPTED_SORT_DESC : query.order === undefined || query.order === "" || query.order === "asc" ? ACCEPTED_SORT_ASC : null;
		if (!sort) return fail(400, "order must be asc or desc");

		const replacements: Record<string, unknown> = { doctorId, statuses, limit: limit + 1 };
		const where = ["a.medic_id = :doctorId", "a.status IN (:statuses)"];
		if (query.date !== undefined && query.date !== "" && (query.from || query.to)) return fail(400, "Use either date, or from and to");
		if (query.date) {
			const day = parseLocalDate(String(query.date), DEFAULT_TIMEZONE);
			if (!day) return fail(400, "date must be a real calendar date like 2026-12-07");
			replacements.start = localToInstant(day, 0);
			replacements.end = localToInstant(day.plus({ days: 1 }), 0);
			where.push("a.schedule_date >= :start AND a.schedule_date < :end");
		} else {
			if (query.from) {
				const from = parseLocalDate(String(query.from), DEFAULT_TIMEZONE);
				if (!from) return fail(400, "from must be a real calendar date like 2026-12-07");
				replacements.start = localToInstant(from, 0);
				where.push("a.schedule_date >= :start");
			}
			if (query.to) {
				const to = parseLocalDate(String(query.to), DEFAULT_TIMEZONE);
				if (!to) return fail(400, "to must be a real calendar date like 2026-12-07");
				replacements.end = localToInstant(to.plus({ days: 1 }), 0);
				where.push("a.schedule_date < :end");
			}
			if (replacements.start && replacements.end && (replacements.end as Date) <= (replacements.start as Date)) return fail(400, "to must not be before from");
			// With no dates, the default "still to happen" view starts now
			if (!query.from && !query.to && stage === "confirmed") where.push("a.schedule_date >= now() - interval '1 hour'");
		}
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this list");
			where.push(keysetPredicate(sort, values, replacements));
		}
		const rows = (await db().query(`${DOCTOR_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${orderBy(sort)} LIMIT :limit`, { replacements, type: QueryTypes.SELECT })) as any[];
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Accepted appointments retrieved successfully",
			data: {
				timezone: DEFAULT_TIMEZONE,
				items: page.map((row) => serializeForDoctor(row, new Date())),
				nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null,
			},
		};
	}

	static async detail(doctorId: number, appointmentId: number): Promise<ApiResponse> {
		if (!Number.isInteger(appointmentId) || appointmentId <= 0) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		const [row] = (await db().query(`${DOCTOR_SELECT} WHERE a.id = :appointmentId AND a.medic_id = :doctorId AND a.status <> 'awaiting_payment'`, { replacements: { appointmentId, doctorId }, type: QueryTypes.SELECT })) as any[];
		if (!row) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		const base = serializeForDoctor(row, new Date());
		const q = (text: string) => db().query(text, { replacements: { appointmentId, doctorId, patientId: row.appointment_booked_by }, type: QueryTypes.SELECT }) as Promise<any[]>;
		const [[extra], [earning], [conversation], [review], events] = await Promise.all([
			q(`SELECT a.created_at, a.service_charge_kobo, a.total_kobo, a.paid_kobo, a.refunded_kobo, a.declined_at, a.cancelled_at, a.started_at, a.completed_at, a.reschedule_count,
			          u.first_name AS booker_first_name, u.last_name AS booker_last_name
			     FROM appointments a LEFT JOIN users u ON u.id = a.appointment_booked_by WHERE a.id = :appointmentId`),
			q(`SELECT amount_kobo, status, release_at, released_at FROM doctor_earnings WHERE appointment_id = :appointmentId AND doctor_id = :doctorId ORDER BY id DESC LIMIT 1`),
			q(`SELECT id, doctor_unread, last_message_at, last_message_preview FROM conversations WHERE doctor_id = :doctorId AND patient_id = :patientId LIMIT 1`),
			q(`SELECT rating, comment, created_at FROM doctor_reviews WHERE appointment_id = :appointmentId AND doctor_id = :doctorId LIMIT 1`),
			q(`SELECT type, actor_type, created_at FROM appointment_events WHERE appointment_id = :appointmentId ORDER BY created_at, id`),
		]);
		const iso = (value: any) => (value ? new Date(value).toISOString() : null);
		const kobo = (value: any) => (value === null || value === undefined ? null : Number(value));
		const booker = [extra?.booker_first_name, extra?.booker_last_name].filter(Boolean).join(" ") || null;
		return {
			status: true,
			code: 200,
			message: "Appointment retrieved successfully",
			data: {
				...base,
				// For a dependent or a pet, the account holder who made the booking
				bookedBy: base.patient.kind === "self" ? null : booker,
				bookedAt: iso(extra?.created_at),
				rescheduleCount: Number(extra?.reschedule_count || 0),
				payment: {
					consultationFeeKobo: base.rateKobo,
					serviceChargeKobo: kobo(extra?.service_charge_kobo),
					totalKobo: kobo(extra?.total_kobo),
					paidKobo: kobo(extra?.paid_kobo),
					refundedKobo: kobo(extra?.refunded_kobo) || 0,
					paidAt: base.paidAt,
				},
				// What the doctor earns from this appointment, and when it can be withdrawn
				earning: earning
					? { amountKobo: Number(earning.amount_kobo), status: earning.status, availableAt: iso(earning.release_at), releasedAt: iso(earning.released_at) }
					: null,
				timeline: {
					paidAt: base.paidAt,
					acceptedAt: iso(row.accepted_at),
					declinedAt: iso(extra?.declined_at),
					startedAt: iso(extra?.started_at),
					completedAt: iso(extra?.completed_at),
					cancelledAt: iso(extra?.cancelled_at),
				},
				conversation: conversation
					? { conversationId: String(conversation.id), unread: Number(conversation.doctor_unread || 0), lastMessageAt: iso(conversation.last_message_at), lastMessagePreview: conversation.last_message_preview }
					: null,
				review: review ? { rating: Number(review.rating), comment: review.comment, createdAt: iso(review.created_at) } : null,
				history: events.map((event) => ({ type: event.type, by: event.actor_type, at: iso(event.created_at) })),
			},
		};
	}

	/** One local day's appointments (the list under the calendar). Unpaid holds are not shown: they are not the doctor's yet. */
	static async scheduleForDay(doctorId: number, date: string): Promise<ApiResponse> {
		const day = parseLocalDate(date, DEFAULT_TIMEZONE);
		if (!day) return fail(400, "date must be a real calendar date like 2026-12-07");
		const start = localToInstant(day, 0);
		const end = localToInstant(day.plus({ days: 1 }), 0);
		const rows = (await db().query(
			`${DOCTOR_SELECT} WHERE a.medic_id = :doctorId AND a.schedule_date >= :start AND a.schedule_date < :end AND a.status IN ('pending','confirmed','checked_in','in_progress','completed') ORDER BY a.schedule_date ASC, a.id ASC LIMIT 200`,
			{ replacements: { doctorId, start, end }, type: QueryTypes.SELECT }
		)) as any[];
		const now = new Date();
		return { status: true, code: 200, message: "Schedule retrieved successfully", data: { date, timezone: DEFAULT_TIMEZONE, items: rows.map((row) => serializeForDoctor(row, now)) } };
	}

	/** For each day of a month: how many appointments (the dots on the calendar). */
	static async scheduleCalendar(doctorId: number, month: string): Promise<ApiResponse> {
		const first = parseLocalMonth(month, DEFAULT_TIMEZONE);
		if (!first) return fail(400, "month must look like 2026-12");
		const start = localToInstant(first, 0);
		const end = localToInstant(first.plus({ months: 1 }), 0);
		const rows = (await db().query(
			`SELECT to_char(a.schedule_date AT TIME ZONE :zone, 'YYYY-MM-DD') AS day, count(*)::int AS total, count(*) FILTER (WHERE a.status = 'pending')::int AS pending
			   FROM appointments a
			  WHERE a.medic_id = :doctorId AND a.schedule_date >= :start AND a.schedule_date < :end AND a.status IN ('pending','confirmed','checked_in','in_progress','completed')
			  GROUP BY 1 ORDER BY 1`,
			{ replacements: { doctorId, start, end, zone: DEFAULT_TIMEZONE }, type: QueryTypes.SELECT }
		)) as any[];
		return { status: true, code: 200, message: "Calendar retrieved successfully", data: { month, timezone: DEFAULT_TIMEZONE, days: rows.map((row) => ({ date: row.day, appointments: row.total, pending: row.pending })) } };
	}

	// ---------------------------------------------------------------------------------------------------------------- answering a request

	static async accept(doctorId: number, appointmentId: number): Promise<ApiResponse> {
		return db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
			if (!appointment || appointment.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			if (appointment.status === "confirmed") return { status: true, code: 200, message: "Appointment already accepted", data: { appointmentId, status: "confirmed" } };
			if (appointment.status !== "pending") return fail(409, `This request is ${appointment.status.replace("_", " ")}, so it cannot be accepted.`, { code: "NOT_PENDING" });
			if (!appointment.scheduleDate || appointment.scheduleDate <= new Date()) return fail(409, "The time of this request has already passed.", { code: "TOO_LATE" });

			await appointment.update({ status: "confirmed", acceptedAt: new Date() }, { transaction: t });
			await recordAppointmentEvent(appointment.id, "accepted", "doctor", doctorId, null, "patient", t);
			return { status: true, code: 200, message: "Appointment accepted", data: { appointmentId, status: "confirmed" } };
		});
	}

	static async decline(doctorId: number, appointmentId: number, reason?: string): Promise<ApiResponse> {
		return db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
			if (!appointment || appointment.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			if (appointment.status === "declined") return { status: true, code: 200, message: "Appointment already declined", data: { appointmentId, status: "declined" } };
			if (appointment.status !== "pending") return fail(409, `This request is ${appointment.status.replace("_", " ")}, so it cannot be declined. Use cancel instead.`, { code: "NOT_PENDING" });

			await appointment.update({ status: "declined", declinedAt: new Date(), cancelledBy: "doctor", cancelReasonNote: reason || null }, { transaction: t });
			const refund = await AppointmentRefundService.refundInTransaction(appointment, (appointment.paidKobo || 0) - (appointment.refundedKobo || 0), "appointment_declined", "doctor", doctorId, reason || null, t);
			await recordAppointmentEvent(appointment.id, "declined", "doctor", doctorId, { reason: reason || null, refundKobo: refund.outcome === "refunded" ? refund.refund.amountKobo : 0 }, "patient", t);
			return { status: true, code: 200, message: "Appointment declined and the patient has been refunded", data: { appointmentId, status: "declined" } };
		});
	}

	/** Called by the timeout job for a request nobody answered. Same outcome as a decline, done by the system. */
	static async autoDecline(appointmentId: number): Promise<boolean> {
		return db().transaction(async (t) => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId }, transaction: t, lock: true });
			if (!appointment || appointment.status !== "pending" || !appointment.paidAt || !appointment.scheduleDate) return false;
			// Decided again under the lock: the doctor may have just answered
			if (doctorResponseDeadline(appointment.paidAt, appointment.scheduleDate).getTime() > Date.now() && appointment.scheduleDate.getTime() > Date.now()) return false;

			await appointment.update({ status: "declined", declinedAt: new Date(), cancelledBy: "system", cancelReasonCode: "no_response" }, { transaction: t });
			const refund = await AppointmentRefundService.refundInTransaction(appointment, (appointment.paidKobo || 0) - (appointment.refundedKobo || 0), "appointment_not_answered", "system", null, null, t);
			await recordAppointmentEvent(appointment.id, "auto_declined", "system", null, { refundKobo: refund.outcome === "refunded" ? refund.refund.amountKobo : 0 }, "both", t);
			return true;
		});
	}

	// ---------------------------------------------------------------------------------------------------------------- cancel / reschedule

	static async cancel(doctorId: number, appointmentId: number, reason: string): Promise<ApiResponse> {
		return db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
			if (!appointment || appointment.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			if (appointment.status === "cancelled") return { status: true, code: 200, message: "Appointment already cancelled", data: { appointmentId, status: "cancelled" } };
			if (appointment.status !== "pending" && appointment.status !== "confirmed") return fail(409, "This appointment can no longer be cancelled.", { code: "NOT_CANCELLABLE" });
			if (!appointment.scheduleDate || appointment.scheduleDate <= new Date()) return fail(409, "This appointment has already started.", { code: "NOT_CANCELLABLE" });

			const decision = decideRefund(
				{ status: appointment.status, startsAt: appointment.scheduleDate, paidKobo: appointment.paidKobo || 0, refundedKobo: appointment.refundedKobo || 0, serviceChargeKobo: appointment.serviceChargeKobo || 0 },
				"doctor",
				new Date()
			);
			await appointment.update({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "doctor", cancelReasonCode: "doctor_cancelled", cancelReasonNote: reason }, { transaction: t });
			const refund = await AppointmentRefundService.refundInTransaction(appointment, decision.refundKobo, "appointment_cancelled_by_doctor", "doctor", doctorId, reason, t);
			await recordAppointmentEvent(appointment.id, "cancelled", "doctor", doctorId, { reason, refundKobo: refund.outcome === "refunded" ? refund.refund.amountKobo : 0 }, "patient", t);
			return { status: true, code: 200, message: "Appointment cancelled and the patient has been refunded", data: { appointmentId, status: "cancelled" } };
		});
	}

	static async reschedule(doctorId: number, appointmentId: number, startsAtText: string): Promise<ApiResponse> {
		const startsAt = parseInstant(startsAtText);
		if (!startsAt) return fail(400, "startsAt must be an ISO-8601 time with a zone, for example 2026-12-07T07:00:00Z");
		const current = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId } });
		if (!current || current.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		if (current.status !== "pending" && current.status !== "confirmed") return fail(409, "This appointment cannot be rescheduled.", { code: "NOT_RESCHEDULABLE" });
		if (!current.scheduleDate || current.scheduleDate <= new Date()) return fail(409, "This appointment has already started.", { code: "NOT_RESCHEDULABLE" });
		if (startsAt.getTime() === current.scheduleDate.getTime()) return fail(400, "Please choose a different time.");

		const free = await AvailabilityService.isSlotFree(doctorId, startsAt, current.durationMinutes || cfg().slotMinutes, new Date(), current.id);
		if (!free.ok) return fail(409, free.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: free.code || "SLOT_TAKEN", reason: free.reason });

		try {
			return await db().transaction(async (t): Promise<ApiResponse> => {
				await AvailabilityService.lockDoctor(doctorId, t);
				const again = await AvailabilityService.isSlotFree(doctorId, startsAt, current.durationMinutes || cfg().slotMinutes, new Date(), current.id, t);
				if (!again.ok) return fail(409, again.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: again.code || "SLOT_TAKEN", reason: again.reason });
				const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
				if (!appointment || (appointment.status !== "pending" && appointment.status !== "confirmed")) return fail(409, "This appointment cannot be rescheduled.", { code: "NOT_RESCHEDULABLE" });
				const previous = appointment.scheduleDate;
				const duration = appointment.durationMinutes || cfg().slotMinutes;
				await appointment.update({ scheduleDate: startsAt, endsAt: addMinutes(startsAt, duration) }, { transaction: t });
				await recordAppointmentEvent(appointment.id, "rescheduled", "doctor", doctorId, { from: previous.toISOString(), to: startsAt.toISOString() }, "patient", t);
				return { status: true, code: 200, message: "Appointment rescheduled. The patient has been told.", data: { appointmentId, startsAt: startsAt.toISOString(), endsAt: addMinutes(startsAt, duration).toISOString() } };
			});
		} catch (error: any) {
			const code = pgCode(error);
			const constraint = pgConstraint(error);
			if (code === "23P01" || constraint === "appointments_doctor_slot_unique") return fail(409, "That time was just taken.", { code: "SLOT_TAKEN" });
			if (constraint === "appointments_patient_person_slot_unique") return fail(409, "The patient already has an appointment at that time.", { code: "ALREADY_BOOKED" });
			throw error;
		}
	}

	// ---------------------------------------------------------------------------------------------------------------- the consultation itself

	static async start(doctorId: number, appointmentId: number): Promise<ApiResponse> {
		return db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
			if (!appointment || appointment.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			if (appointment.status === "in_progress") return { status: true, code: 200, message: "Consultation already started", data: { appointmentId, status: "in_progress" } };
			if (appointment.status !== "confirmed") return fail(409, "Only an accepted appointment can be started.", { code: "NOT_CONFIRMED" });
			const now = new Date();
			if (now.getTime() < appointment.scheduleDate.getTime() - cfg().startEarlyMinutes * 60_000) return fail(409, `You can start ${cfg().startEarlyMinutes} minutes before the appointment.`, { code: "TOO_EARLY" });
			if (appointment.endsAt && now >= appointment.endsAt) return fail(409, "The time of this appointment has passed.", { code: "TOO_LATE" });

			await appointment.update({ status: "in_progress", startedAt: now }, { transaction: t });
			await recordAppointmentEvent(appointment.id, "started", "doctor", doctorId, null, "patient", t);
			return { status: true, code: 200, message: "Consultation started", data: { appointmentId, status: "in_progress" } };
		});
	}

	static async complete(doctorId: number, appointmentId: number): Promise<ApiResponse> {
		const result = await db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, medicId: doctorId }, transaction: t, lock: true });
			if (!appointment || appointment.status === "awaiting_payment") return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			if (appointment.status === "completed") return { status: true, code: 200, message: "Consultation already completed", data: { appointmentId, status: "completed" } };
			const startedOrDue = appointment.status === "in_progress" || (appointment.status === "confirmed" && appointment.scheduleDate <= new Date());
			if (!startedOrDue) return fail(409, "Only a consultation that has started can be completed.", { code: "NOT_STARTED" });

			const completedAt = new Date();
			await appointment.update({ status: "completed", completedAt }, { transaction: t });
			// The doctor earns the consultation fee (never the service charge); it is counted in the same transaction as the completion
			if ((appointment.paidKobo || 0) > 0 && (appointment.refundedKobo || 0) === 0) {
				await DoctorEarningsService.record({ doctorId, appointmentId: appointment.id, amountKobo: appointment.rateKobo || 0, reason: "completed" }, t, completedAt);
			}
			await recordAppointmentEvent(appointment.id, "completed", "doctor", doctorId, null, "patient", t);
			return { status: true, code: 200, message: "Consultation completed", data: { appointmentId, status: "completed" } };
		});
		// "patients seen" on the consultant list
		if (result.status) DoctorDirectoryService.refreshSafe(doctorId);
		return result;
	}
}

