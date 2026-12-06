import { QueryTypes } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { AvailabilityService } from "../availability/Availability.service";
import { DoctorConsultationRate } from "../doctor_rates/DoctorConsultationRate.model";
import { clampLimit, decodeCursor, encodeCursor, keysetPredicate, orderBy, SortColumn } from "../consultants/Consultants.service";
import { Appointment } from "./Appointment.model";
import { DoctorEarningsService } from "../finances/DoctorEarnings.service";
import { recordAppointmentEvent } from "./AppointmentEvents";
import { AppointmentPaymentService } from "./AppointmentPayment.service";
import { AppointmentRefundService } from "./AppointmentRefund.service";
import { Actions, decideRefund, newBookingCode, patientActions, priceFor } from "./AppointmentPolicy";
import { DEFAULT_TIMEZONE, addMinutes, parseInstant, toLocal } from "./appointment-time";

const db = () => Appointment.sequelize!;
const cfg = () => applicationConfig.appointments!;
const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });
const pgCode = (error: any): string | undefined => error?.parent?.code || error?.original?.code || error?.code;
const pgConstraint = (error: any): string | undefined => error?.parent?.constraint || error?.original?.constraint || error?.constraint;

const MAX_OPEN_HOLDS = 3;

export interface BookInput {
	doctorId: number | null;
	consultationType: string;
	patientKind: "self" | "dependent" | "pet";
	patientName: string;
	gender: "male" | "female";
	age: number;
	startsAt: string;
	symptoms?: string[];
	additionalInfo?: string;
}

/** A row of the patient's own appointment list / detail, with the consultant's name and the actions the app may show. */
const serializePatient = (row: any, now: Date) => {
	const startsAt: Date | null = row.schedule_date ? new Date(row.schedule_date) : null;
	const endsAt: Date | null = row.ends_at ? new Date(row.ends_at) : null;
	// An unpaid hold that has run out is shown as expired even before the job marks it
	const status = row.status === "awaiting_payment" && row.hold_expires_at && new Date(row.hold_expires_at) <= now ? "expired" : row.status;
	const actions: Actions = startsAt
		? patientActions(
				{
					status,
					startsAt,
					endsAt,
					paidKobo: Number(row.paid_kobo || 0),
					refundedKobo: Number(row.refunded_kobo || 0),
					serviceChargeKobo: Number(row.service_charge_kobo || 0),
					rescheduleCount: Number(row.reschedule_count || 0),
					reviewed: Boolean(row.reviewed),
				},
				now
		  )
		: { canPay: false, canCancel: false, canReschedule: false, canReview: false, canRebook: false };
	return {
		id: Number(row.id),
		bookingCode: row.booking_code,
		status,
		consultant: { doctorId: row.medic_id === null ? null : Number(row.medic_id), name: row.doctor_name || null, speciality: row.speciality_label || null, profileImage: row.profile_image || null },
		consultationType: { key: row.consultation_type, name: row.type_name || row.consultation_type },
		patient: { kind: row.patient_kind, name: row.patient_name, gender: row.gender, age: row.age },
		startsAt: startsAt ? startsAt.toISOString() : null,
		endsAt: endsAt ? endsAt.toISOString() : null,
		// month label for the grouped list ("February"), in the doctor's zone
		monthKey: startsAt ? toLocal(startsAt, DEFAULT_TIMEZONE).toFormat("yyyy-LL") : null,
		timezone: DEFAULT_TIMEZONE,
		durationMinutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
		amounts: {
			rateKobo: row.rate_kobo === null ? null : Number(row.rate_kobo),
			serviceChargeKobo: row.service_charge_kobo === null ? null : Number(row.service_charge_kobo),
			totalKobo: row.total_kobo === null ? null : Number(row.total_kobo),
			paidKobo: Number(row.paid_kobo || 0),
			refundedKobo: Number(row.refunded_kobo || 0),
		},
		symptoms: row.symptoms || [],
		additionalInfo: row.additional_info,
		// Set while the booking is unpaid and the doctor changed their fee: show what it was, what it is now, and whether more is needed
		priceChange:
			status === "awaiting_payment" && row.price_changed_at && row.previous_total_kobo !== null
				? { previousTotalKobo: Number(row.previous_total_kobo), newTotalKobo: Number(row.total_kobo), increased: Number(row.total_kobo) > Number(row.previous_total_kobo), changedAt: new Date(row.price_changed_at).toISOString() }
				: null,
		holdExpiresAt: status === "awaiting_payment" && row.hold_expires_at ? new Date(row.hold_expires_at).toISOString() : null,
		cancelledBy: row.cancelled_by,
		cancelReason: row.cancel_reason_code,
		actions,
	};
};

const APPOINTMENT_SELECT = `
	SELECT a.id, a.booking_code, a.status, a.medic_id, a.schedule_date, a.schedule_date::text AS schedule_date_raw, a.ends_at, a.duration_minutes, a.consultation_type,
	       a.patient_kind, a.patient_name, a.gender, a.age, a.symptoms, a.additional_info, a.rate_kobo, a.service_charge_kobo, a.total_kobo, a.paid_kobo, a.refunded_kobo,
	       a.hold_expires_at, a.cancelled_by, a.cancel_reason_code, a.reschedule_count, a.previous_total_kobo, a.price_changed_at,
	       coalesce(d.display_name, nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '')) AS doctor_name,
	       d.profile_image, d.speciality_label, ct.name AS type_name, (r.id IS NOT NULL) AS reviewed
	  FROM appointments a
	  LEFT JOIN doctor_directory d ON d.doctor_id = a.medic_id
	  LEFT JOIN users u ON u.id = a.medic_id
	  LEFT JOIN consultation_types ct ON ct.key = a.consultation_type
	  LEFT JOIN doctor_reviews r ON r.appointment_id = a.id`;

const MINE_SORT: Record<string, SortColumn[]> = {
	upcoming: [
		{ column: "a.schedule_date", direction: "ASC", cast: "timestamptz", rowKey: "schedule_date_raw" },
		{ column: "a.id", direction: "ASC", cast: "int", rowKey: "id" },
	],
	completed: [
		{ column: "a.schedule_date", direction: "DESC", cast: "timestamptz", rowKey: "schedule_date_raw" },
		{ column: "a.id", direction: "DESC", cast: "int", rowKey: "id" },
	],
};
MINE_SORT.cancelled = MINE_SORT.completed;

const TAB_FILTER: Record<string, string> = {
	// still to happen (an unpaid booking only while its hold lasts)
	upcoming: `(a.status IN ('pending','confirmed','checked_in','in_progress') OR (a.status = 'awaiting_payment' AND a.hold_expires_at > now()))`,
	completed: `a.status = 'completed'`,
	cancelled: `(a.status IN ('cancelled','declined','no_show','expired') OR (a.status = 'awaiting_payment' AND a.hold_expires_at <= now()))`,
};

export class AppointmentBookingService {
	// ---------------------------------------------------------------------------------------------------------------- quote

	static async quote(userId: number, input: { doctorId: number; startsAt: string }): Promise<ApiResponse> {
		const startsAt = parseInstant(input.startsAt);
		if (!startsAt) return fail(400, "startsAt must be an ISO-8601 time with a zone, for example 2026-12-07T07:00:00Z");

		const [doctor] = (await db().query(`SELECT doctor_id, display_name, profile_image, speciality_label, rating_avg, review_count FROM doctor_directory WHERE doctor_id = :doctorId AND is_listed`, {
			replacements: { doctorId: input.doctorId },
			type: QueryTypes.SELECT,
		})) as any[];
		if (!doctor) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
		const rate = await DoctorConsultationRate.findOne({ where: { doctorId: input.doctorId, isActive: true } });
		if (!rate) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });

		const free = await AvailabilityService.isSlotFree(input.doctorId, startsAt, cfg().slotMinutes);
		const pricing = priceFor(rate.amountKobo);
		return {
			status: true,
			code: 200,
			message: "Quote ready",
			data: {
				subtotalKobo: pricing.rateKobo,
				serviceChargeKobo: pricing.serviceChargeKobo,
				totalKobo: pricing.totalKobo,
				startsAt: startsAt.toISOString(),
				endsAt: addMinutes(startsAt, cfg().slotMinutes).toISOString(),
				durationMinutes: cfg().slotMinutes,
				timezone: DEFAULT_TIMEZONE,
				slotValid: free.ok,
				slotProblem: free.ok ? null : free.reason,
				consultant: { doctorId: Number(doctor.doctor_id), name: doctor.display_name, speciality: doctor.speciality_label, profileImage: doctor.profile_image, rating: Number(doctor.rating_avg), reviewCount: Number(doctor.review_count) },
			},
		};
	}

	// ---------------------------------------------------------------------------------------------------------------- book

	static async book(userId: number, input: BookInput): Promise<ApiResponse> {
		const startsAt = parseInstant(input.startsAt);
		if (!startsAt) return fail(400, "startsAt must be an ISO-8601 time with a zone, for example 2026-12-07T07:00:00Z");

		const [type] = (await db().query(`SELECT key FROM consultation_types WHERE key = :key AND is_active = true`, { replacements: { key: input.consultationType }, type: QueryTypes.SELECT })) as any[];
		if (!type) return fail(400, "That consultation type is not available.", { code: "UNKNOWN_CONSULTATION_TYPE" });

		const [holds] = (await db().query(`SELECT count(*)::int AS n FROM appointments WHERE appointment_booked_by = :userId AND status = 'awaiting_payment' AND hold_expires_at > now()`, {
			replacements: { userId },
			type: QueryTypes.SELECT,
		})) as any[];
		if (holds.n >= MAX_OPEN_HOLDS) return fail(429, `You already have ${MAX_OPEN_HOLDS} bookings waiting for payment. Pay for or cancel one first.`, { code: "TOO_MANY_HOLDS" });

		// A named consultant, or (no preference) the consultants of that type who are free then, least busy first
		let candidates: number[];
		if (input.doctorId) {
			candidates = [input.doctorId];
		} else {
			const rows = (await db().query(
				`SELECT d.doctor_id FROM doctor_directory d
				  WHERE d.is_listed AND d.consultation_type_keys @> ARRAY[:key]::text[]
				  ORDER BY (SELECT count(*) FROM appointments a WHERE a.medic_id = d.doctor_id AND a.status IN ('pending','confirmed') AND a.schedule_date > now()) ASC, d.rating_avg DESC, d.doctor_id
				  LIMIT 40`,
				{ replacements: { key: input.consultationType }, type: QueryTypes.SELECT }
			)) as any[];
			candidates = rows.map((row) => Number(row.doctor_id));
			if (!candidates.length) return fail(404, "No consultant is available for that consultation type.", { code: "NO_CONSULTANT" });
		}

		let lastProblem: ApiResponse | null = null;
		for (const doctorId of candidates) {
			const attempt = await this.tryBook(userId, doctorId, startsAt, input);
			if (attempt.status) return attempt;
			// With no preference, try the next consultant; with a named one, report why
			lastProblem = attempt;
			if (input.doctorId) return attempt;
			if (attempt.data?.code === "ALREADY_BOOKED" || attempt.data?.code === "TOO_MANY_HOLDS") return attempt;
		}
		return lastProblem || fail(409, "No consultant is free at that time. Please choose another time.", { code: "SLOT_TAKEN" });
	}

	private static async tryBook(userId: number, doctorId: number, startsAt: Date, input: BookInput): Promise<ApiResponse> {
		const [doctor] = (await db().query(`SELECT doctor_id, consultation_type_keys FROM doctor_directory WHERE doctor_id = :doctorId AND is_listed`, { replacements: { doctorId }, type: QueryTypes.SELECT })) as any[];
		if (!doctor) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
		if (!doctor.consultation_type_keys.includes(input.consultationType)) return fail(400, "This consultant does not offer that consultation type.", { code: "TYPE_NOT_OFFERED" });
		if (doctorId === userId) return fail(400, "You cannot book yourself.");

		const rate = await DoctorConsultationRate.findOne({ where: { doctorId, isActive: true } });
		if (!rate) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });

		const now = new Date();
		const free = await AvailabilityService.isSlotFree(doctorId, startsAt, cfg().slotMinutes, now);
		if (!free.ok) return fail(409, free.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: free.code || "SLOT_TAKEN", reason: free.reason });

		const pricing = priceFor(rate.amountKobo);
		const endsAt = addMinutes(startsAt, cfg().slotMinutes);

		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				const created = await db().transaction(async (t): Promise<Appointment | ApiResponse> => {
					// Lock order is always: this person, then this consultant, then rows. The person lock makes "at most 3 unpaid bookings"
					// true even when many requests arrive at once; the consultant lock stops a time being booked while it is being removed.
					await db().query(`SELECT pg_advisory_xact_lock(:key)`, { replacements: { key: 42_000_000 + (userId % 1_000_000) }, transaction: t });
					const [holds] = (await db().query(`SELECT count(*)::int AS n FROM appointments WHERE appointment_booked_by = :userId AND status = 'awaiting_payment' AND hold_expires_at > now()`, {
						replacements: { userId },
						type: QueryTypes.SELECT,
						transaction: t,
					})) as any[];
					if (holds.n >= MAX_OPEN_HOLDS) return fail(429, `You already have ${MAX_OPEN_HOLDS} bookings waiting for payment. Pay for or cancel one first.`, { code: "TOO_MANY_HOLDS" });
					await AvailabilityService.lockDoctor(doctorId, t);
					const stillFree = await AvailabilityService.isSlotFree(doctorId, startsAt, cfg().slotMinutes, new Date(), undefined, t);
					if (!stillFree.ok) return fail(409, stillFree.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: stillFree.code || "SLOT_TAKEN", reason: stillFree.reason });

					// Holds that ran out on this time are released first, so a patient who walked away never blocks the time
					await db().query(
						`UPDATE appointments SET status = 'expired', updated_at = now()
						  WHERE medic_id = :doctorId AND status = 'awaiting_payment' AND hold_expires_at <= now() AND schedule_date < :endsAt AND ends_at > :startsAt`,
						{ replacements: { doctorId, startsAt, endsAt }, transaction: t }
					);
					const appointment = await Appointment.create(
						{
							appointmentBookedBy: userId,
							patientName: input.patientName.trim(),
							gender: input.gender,
							age: input.age,
							medicId: doctorId,
							scheduleDate: startsAt,
							endsAt,
							durationMinutes: cfg().slotMinutes,
							additionalInfo: input.additionalInfo ? input.additionalInfo.trim() : null,
							consultationType: input.consultationType,
							patientKind: input.patientKind,
							symptoms: input.symptoms && input.symptoms.length ? input.symptoms : null,
							status: "awaiting_payment",
							bookingCode: newBookingCode(),
							rateKobo: pricing.rateKobo,
							serviceChargeKobo: pricing.serviceChargeKobo,
							totalKobo: pricing.totalKobo,
							paidKobo: 0,
							refundedKobo: 0,
							holdExpiresAt: new Date(now.getTime() + cfg().holdMinutes * 60_000),
							rescheduleCount: 0,
						},
						{ transaction: t }
					);
					await recordAppointmentEvent(appointment.id, "booked", "patient", userId, { doctorId, startsAt: startsAt.toISOString() }, null, t);
					return appointment;
				});
				if (!(created instanceof Appointment)) return created;
				const detail = await this.detail(userId, created.id);
				return { ...detail, code: 201, message: "Time held. Pay to confirm your booking." };
			} catch (error: any) {
				const code = pgCode(error);
				const constraint = pgConstraint(error);
				if (code === "23P01" || constraint === "appointments_doctor_slot_unique") return fail(409, "Sorry, that time was just taken. Please choose another time.", { code: "SLOT_TAKEN" });
				if (constraint === "appointments_patient_person_slot_unique") return fail(409, "This person already has an appointment at that time.", { code: "ALREADY_BOOKED" });
				if (constraint === "appointments_booking_code_unique") continue; // a code collision: try another code
				throw error;
			}
		}
		throw new Error("Could not create a unique booking code");
	}

	// ---------------------------------------------------------------------------------------------------------------- pay

	static async pay(userId: number, appointmentId: number, method: "wallet" | "card" | "bank_transfer"): Promise<ApiResponse> {
		if (method === "wallet") return AppointmentPaymentService.payWithWallet(userId, appointmentId);
		return AppointmentPaymentService.startExternalPayment(userId, appointmentId, method);
	}

	// ---------------------------------------------------------------------------------------------------------------- read

	static async detail(userId: number, appointmentId: number): Promise<ApiResponse> {
		if (!Number.isInteger(appointmentId) || appointmentId <= 0) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		const [row] = (await db().query(`${APPOINTMENT_SELECT} WHERE a.id = :appointmentId AND a.appointment_booked_by = :userId`, { replacements: { appointmentId, userId }, type: QueryTypes.SELECT })) as any[];
		// Someone else's appointment is "not found", never "forbidden": its existence is not ours to confirm
		if (!row) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		return { status: true, code: 200, message: "Appointment retrieved successfully", data: serializePatient(row, new Date()) };
	}

	static async listMine(userId: number, query: Record<string, any>): Promise<ApiResponse> {
		const tab = typeof query.tab === "string" && query.tab ? query.tab : "upcoming";
		const sort = MINE_SORT[tab];
		if (!sort) return fail(400, "tab must be upcoming, completed or cancelled");
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { userId, limit: limit + 1 };
		const where = ["a.appointment_booked_by = :userId", TAB_FILTER[tab]];
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this tab");
			where.push(keysetPredicate(sort, values, replacements));
		}
		const rows = (await db().query(`${APPOINTMENT_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${orderBy(sort)} LIMIT :limit`, { replacements, type: QueryTypes.SELECT })) as any[];
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		const now = new Date();
		return {
			status: true,
			code: 200,
			message: "Appointments retrieved successfully",
			data: {
				items: page.map((row) => serializePatient(row, now)),
				nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null,
			},
		};
	}

	// ---------------------------------------------------------------------------------------------------------------- cancel

	static async cancel(userId: number, appointmentId: number, input: { reasonCode: string; note?: string }): Promise<ApiResponse> {
		const outcome = await db().transaction(async (t): Promise<ApiResponse> => {
			await AppointmentPaymentService.lockOpenPayments(appointmentId, t);
			const appointment = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId }, transaction: t, lock: true });
			if (!appointment) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			const now = new Date();

			if (["cancelled", "declined", "expired"].includes(appointment.status)) {
				return { status: true, code: 200, message: "This appointment is already cancelled.", data: { appointmentId, status: appointment.status, refundKobo: 0, alreadyCancelled: true } };
			}
			if (appointment.status === "awaiting_payment") {
				await AppointmentPaymentService.closeOpenPayments(appointment.id, t);
				await appointment.update({ status: "cancelled", cancelledAt: now, cancelledBy: "patient", cancelReasonCode: input.reasonCode, cancelReasonNote: input.note || null, holdExpiresAt: null }, { transaction: t });
				await recordAppointmentEvent(appointment.id, "cancelled", "patient", userId, { reason: input.reasonCode, unpaid: true }, null, t);
				return { status: true, code: 200, message: "Booking cancelled", data: { appointmentId, status: "cancelled", refundKobo: 0 } };
			}
			if (appointment.status !== "pending" && appointment.status !== "confirmed") {
				return fail(409, "This appointment can no longer be cancelled.", { code: "NOT_CANCELLABLE" });
			}
			if (!appointment.scheduleDate || appointment.scheduleDate <= now) return fail(409, "This appointment has already started, so it cannot be cancelled.", { code: "NOT_CANCELLABLE" });

			const decision = decideRefund(
				{ status: appointment.status, startsAt: appointment.scheduleDate, paidKobo: appointment.paidKobo || 0, refundedKobo: appointment.refundedKobo || 0, serviceChargeKobo: appointment.serviceChargeKobo || 0 },
				"patient",
				now
			);
			await appointment.update({ status: "cancelled", cancelledAt: now, cancelledBy: "patient", cancelReasonCode: input.reasonCode, cancelReasonNote: input.note || null }, { transaction: t });
			let refundKobo = 0;
			if (decision.refundKobo > 0) {
				const refund = await AppointmentRefundService.refundInTransaction(appointment, decision.refundKobo, "appointment_cancelled_by_patient", "customer", userId, input.note || null, t);
				if (refund.outcome === "refunded" || refund.outcome === "already") refundKobo = decision.refundKobo;
			} else if (decision.basis === "too_late" && (appointment.paidKobo || 0) > 0 && (appointment.rateKobo || 0) > 0) {
				// Cancelled too late for a refund: the doctor kept the slot free for nothing, so they earn the fee (the service charge stays with us)
				await DoctorEarningsService.record({ doctorId: appointment.medicId, appointmentId: appointment.id, amountKobo: appointment.rateKobo || 0, reason: "late_cancellation" }, t, now);
			}
			await recordAppointmentEvent(appointment.id, "cancelled", "patient", userId, { reason: input.reasonCode, refundKobo, basis: decision.basis }, "both", t);
			return { status: true, code: 200, message: "Appointment cancelled", data: { appointmentId, status: "cancelled", refundKobo, basis: decision.basis, note: decision.message } };
		});
		return outcome;
	}

	// ---------------------------------------------------------------------------------------------------------------- reschedule

	static async reschedule(userId: number, appointmentId: number, input: { startsAt: string }): Promise<ApiResponse> {
		const startsAt = parseInstant(input.startsAt);
		if (!startsAt) return fail(400, "startsAt must be an ISO-8601 time with a zone, for example 2026-12-07T07:00:00Z");

		// Cheap look first, so the common "not allowed" answers do not take a lock
		const current = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId } });
		if (!current) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		const now = new Date();
		const actions = patientActions(
			{
				status: current.status,
				startsAt: current.scheduleDate,
				endsAt: current.endsAt,
				paidKobo: current.paidKobo || 0,
				refundedKobo: current.refundedKobo || 0,
				serviceChargeKobo: current.serviceChargeKobo || 0,
				rescheduleCount: current.rescheduleCount || 0,
				reviewed: false,
			},
			now
		);
		if (!actions.canReschedule) return fail(409, actions.reason || "This appointment cannot be rescheduled.", { code: "NOT_RESCHEDULABLE" });
		if (startsAt.getTime() === current.scheduleDate.getTime()) return fail(400, "Please choose a different time.");

		const free = await AvailabilityService.isSlotFree(current.medicId, startsAt, current.durationMinutes || cfg().slotMinutes, now, current.id);
		if (!free.ok) return fail(409, free.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: free.code || "SLOT_TAKEN", reason: free.reason });

		try {
			return await db().transaction(async (t): Promise<ApiResponse> => {
				await AvailabilityService.lockDoctor(current.medicId, t);
				const again = await AvailabilityService.isSlotFree(current.medicId, startsAt, current.durationMinutes || cfg().slotMinutes, new Date(), current.id, t);
				if (!again.ok) return fail(409, again.reason || "That time is not available. Please choose another time.", { code: "SLOT_TAKEN", slotCode: again.code || "SLOT_TAKEN", reason: again.reason });
				const appointment = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId }, transaction: t, lock: true });
				if (!appointment) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
				// The facts may have changed between the look and the lock
				const recheck = patientActions(
					{ status: appointment.status, startsAt: appointment.scheduleDate, endsAt: appointment.endsAt, paidKobo: appointment.paidKobo || 0, refundedKobo: appointment.refundedKobo || 0, serviceChargeKobo: appointment.serviceChargeKobo || 0, rescheduleCount: appointment.rescheduleCount || 0, reviewed: false },
					new Date()
				);
				if (!recheck.canReschedule) return fail(409, recheck.reason || "This appointment cannot be rescheduled.", { code: "NOT_RESCHEDULABLE" });

				const previous = appointment.scheduleDate;
				const duration = appointment.durationMinutes || cfg().slotMinutes;
				await appointment.update({ scheduleDate: startsAt, endsAt: addMinutes(startsAt, duration), rescheduleCount: (appointment.rescheduleCount || 0) + 1 }, { transaction: t });
				await recordAppointmentEvent(appointment.id, "rescheduled", "patient", userId, { from: previous.toISOString(), to: startsAt.toISOString() }, "both", t);
				return { status: true, code: 200, message: "Appointment rescheduled", data: { appointmentId, startsAt: startsAt.toISOString(), endsAt: addMinutes(startsAt, duration).toISOString(), rescheduleCount: (appointment.rescheduleCount || 0) } };
			});
		} catch (error: any) {
			const code = pgCode(error);
			const constraint = pgConstraint(error);
			if (code === "23P01" || constraint === "appointments_doctor_slot_unique") return fail(409, "Sorry, that time was just taken. Please choose another time.", { code: "SLOT_TAKEN" });
			if (constraint === "appointments_patient_person_slot_unique") return fail(409, "This person already has an appointment at that time.", { code: "ALREADY_BOOKED" });
			throw error;
		}
	}
}

