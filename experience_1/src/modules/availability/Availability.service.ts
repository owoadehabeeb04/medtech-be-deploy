import { Op, QueryTypes, Transaction } from "sequelize";
import { DateTime } from "luxon";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { cached } from "../../utils/cache";
import { CONSULTATION_CATEGORIES } from "../consultants/ConsultationCategories";
import { Appointment } from "../appointment/Appointment.model";
import {
	DEFAULT_TIMEZONE,
	addMinutes,
	formatClock,
	localToInstant,
	parseClock,
	parseLocalDate,
	parseLocalMonth,
	toLocal,
	weekdayOf,
} from "../appointment/appointment-time";
import { DoctorDirectoryService } from "../consultants/DoctorDirectory.service";
import { DoctorAvailabilityOverride } from "./DoctorAvailabilityOverride.model";
import { DoctorAvailabilityRule } from "./DoctorAvailabilityRule.model";

export interface WeeklyRange {
	start: string;
	end: string;
}

export interface Slot {
	startsAt: string;
	endsAt: string;
}

type RuleLike = { weekday: number; startMinute: number; endMinute: number };
type OverrideLike = { localDate: string; closed: boolean; slotMinutes: number[] };

const cfg = () => applicationConfig.appointments!;
const MAX_RANGES_PER_DAY = 4;
const MAX_OVERRIDE_SLOTS = 24;
const MAX_WINDOW_DAYS = 31;
const MAX_SANE_DAYS_AHEAD = 365 * 3;

const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });

/** The start of every slot on one day, as minutes after local midnight. Pure: no database, no clock. */
export const daySlotStarts = (rules: RuleLike[], override: OverrideLike | null | undefined, weekday: number, slotMinutes: number): number[] => {
	if (override) {
		if (override.closed) return [];
		return [...new Set(override.slotMinutes)].sort((a, b) => a - b);
	}
	const starts: number[] = [];
	for (const rule of rules) {
		if (rule.weekday !== weekday) continue;
		for (let minute = rule.startMinute; minute + slotMinutes <= rule.endMinute; minute += slotMinutes) starts.push(minute);
	}
	return [...new Set(starts)].sort((a, b) => a - b);
};

export class AvailabilityService {
	// ---------------------------------------------------------------------------------------------------------------- reading (doctor)

	static async getForDoctor(doctorId: number): Promise<ApiResponse> {
		const zone = DEFAULT_TIMEZONE;
		const today = DateTime.now().setZone(zone).toFormat("yyyy-LL-dd");
		const [rules, overrides] = await Promise.all([
			DoctorAvailabilityRule.findAll({ where: { doctorId }, order: [["weekday", "ASC"], ["startMinute", "ASC"]] }),
			DoctorAvailabilityOverride.findAll({ where: { doctorId, localDate: { [Op.gte]: today } }, order: [["localDate", "ASC"]], limit: 400 }),
		]);

		const weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
			weekday,
			ranges: rules.filter((rule) => rule.weekday === weekday).map((rule) => ({ start: formatClock(rule.startMinute), end: formatClock(rule.endMinute) })),
		}));
		return {
			status: true,
			code: 200,
			message: "Availability retrieved successfully",
			data: {
				timezone: zone,
				slotMinutes: cfg().slotMinutes,
				weekly,
				overrides: overrides.map((item) => ({ date: item.localDate, closed: item.closed, slots: item.closed ? [] : item.slotMinutes.map(formatClock) })),
			},
		};
	}

	// ---------------------------------------------------------------------------------------------------------------- writing (doctor)

	static async replaceWeekly(doctorId: number, days: Array<{ weekday: number; ranges: WeeklyRange[] }>): Promise<ApiResponse> {
		const slot = cfg().slotMinutes;
		const rows: Array<{ doctorId: number; weekday: number; startMinute: number; endMinute: number }> = [];
		const seenDays = new Set<number>();

		for (const day of days) {
			if (!Number.isInteger(day.weekday) || day.weekday < 0 || day.weekday > 6) return fail(400, "weekday must be a whole number from 0 (Sunday) to 6 (Saturday)");
			if (seenDays.has(day.weekday)) return fail(400, `weekday ${day.weekday} appears more than once`);
			seenDays.add(day.weekday);
			if (day.ranges.length > MAX_RANGES_PER_DAY) return fail(400, `At most ${MAX_RANGES_PER_DAY} time ranges per day`);

			const parsed: Array<{ start: number; end: number }> = [];
			for (const range of day.ranges) {
				const start = parseClock(range.start);
				// "24:00" is allowed as an end so a day can run to midnight
				const end = range.end === "24:00" ? 1440 : parseClock(range.end);
				if (start === null || end === null) return fail(400, `Times must look like "08:00" (24 hour clock): ${range.start} - ${range.end}`);
				if (start >= end) return fail(400, `A range must end after it starts: ${range.start} - ${range.end}`);
				if (start % slot !== 0 || end % slot !== 0) return fail(400, `Times must fall on a ${slot} minute boundary: ${range.start} - ${range.end}`);
				parsed.push({ start, end });
			}
			parsed.sort((a, b) => a.start - b.start);
			for (let index = 1; index < parsed.length; index += 1) {
				if (parsed[index].start < parsed[index - 1].end) return fail(400, `Ranges on weekday ${day.weekday} overlap`);
			}
			for (const range of parsed) rows.push({ doctorId, weekday: day.weekday, startMinute: range.start, endMinute: range.end });
		}

		const sequelize = DoctorAvailabilityRule.sequelize!;
		const outcome = await sequelize.transaction(async (transaction): Promise<ApiResponse | null> => {
			// Serialise this doctor's edits so two phones cannot interleave a replace
			await sequelize.query(`SELECT pg_advisory_xact_lock(:key)`, { replacements: { key: AvailabilityService.lockKey(doctorId) }, transaction });

			const newRules = rows as unknown as RuleLike[];
			const overrides = await DoctorAvailabilityOverride.findAll({ where: { doctorId }, transaction });
			const conflicts = await AvailabilityService.bookingsOutside(doctorId, newRules, overrides, transaction);
			if (conflicts.length) {
				return fail(409, "Some of these hours would remove times that already have bookings. Cancel or reschedule those first.", { code: "SLOT_HAS_BOOKING", appointments: conflicts.slice(0, 10) });
			}

			await DoctorAvailabilityRule.destroy({ where: { doctorId }, transaction });
			if (rows.length) await DoctorAvailabilityRule.bulkCreate(rows, { transaction });
			return null;
		});
		if (outcome) return outcome;
		// Read after the commit, so the answer shows what was saved
		DoctorDirectoryService.refreshSafe(doctorId);
		const saved = await AvailabilityService.getForDoctor(doctorId);
		return { ...saved, message: "Weekly availability saved successfully" };
	}

	static async putOverride(doctorId: number, date: string, body: { closed?: boolean; slots?: string[] }): Promise<ApiResponse> {
		const zone = DEFAULT_TIMEZONE;
		const day = parseLocalDate(date, zone);
		if (!day) return fail(400, "date must be a real calendar date like 2026-12-07");
		const today = DateTime.now().setZone(zone).startOf("day");
		if (day < today) return fail(400, "You cannot change a day that has already passed");
		// There is no booking window any more; this only catches a mistyped year
		if (day > today.plus({ days: MAX_SANE_DAYS_AHEAD })) return fail(400, "Dates more than 3 years ahead are not accepted. Please check the year.");

		const closed = body.closed === true;
		let slotMinutes: number[] = [];
		if (!closed) {
			const slots = body.slots || [];
			if (!slots.length) return fail(400, "Send slots, or closed: true to close the day");
			if (slots.length > MAX_OVERRIDE_SLOTS) return fail(400, `At most ${MAX_OVERRIDE_SLOTS} slots in a day`);
			const slot = cfg().slotMinutes;
			const set = new Set<number>();
			for (const value of slots) {
				const minute = parseClock(value);
				if (minute === null) return fail(400, `Times must look like "08:00" (24 hour clock): ${value}`);
				if (minute % slot !== 0) return fail(400, `Times must fall on a ${slot} minute boundary: ${value}`);
				if (minute + slot > 1440) return fail(400, `A slot must finish before midnight: ${value}`);
				set.add(minute);
			}
			slotMinutes = [...set].sort((a, b) => a - b);
		}

		const sequelize = DoctorAvailabilityOverride.sequelize!;
		return sequelize.transaction(async (transaction) => {
			await sequelize.query(`SELECT pg_advisory_xact_lock(:key)`, { replacements: { key: AvailabilityService.lockKey(doctorId) }, transaction });

			const rules = await DoctorAvailabilityRule.findAll({ where: { doctorId }, transaction });
			const next: OverrideLike = { localDate: date, closed, slotMinutes };
			const others = await DoctorAvailabilityOverride.findAll({ where: { doctorId, localDate: { [Op.ne]: date } }, transaction });
			const conflicts = await AvailabilityService.bookingsOutside(doctorId, rules, [...others, next as any], transaction, date);
			if (conflicts.length) {
				return fail(409, "That would remove a time that already has a booking. Cancel or reschedule it first.", { code: "SLOT_HAS_BOOKING", appointments: conflicts.slice(0, 10) });
			}

			const existing = await DoctorAvailabilityOverride.findOne({ where: { doctorId, localDate: date }, transaction });
			if (existing) await existing.update({ closed, slotMinutes }, { transaction });
			else await DoctorAvailabilityOverride.create({ doctorId, localDate: date, closed, slotMinutes }, { transaction });
			return { status: true, code: 200, message: closed ? "Day closed" : "Day updated", data: { date, closed, slots: slotMinutes.map(formatClock) } };
		});
	}

	static async deleteOverride(doctorId: number, date: string): Promise<ApiResponse> {
		const day = parseLocalDate(date, DEFAULT_TIMEZONE);
		if (!day) return fail(400, "date must be a real calendar date like 2026-12-07");
		const sequelize = DoctorAvailabilityOverride.sequelize!;
		return sequelize.transaction(async (transaction) => {
			await sequelize.query(`SELECT pg_advisory_xact_lock(:key)`, { replacements: { key: AvailabilityService.lockKey(doctorId) }, transaction });
			const rules = await DoctorAvailabilityRule.findAll({ where: { doctorId }, transaction });
			const others = await DoctorAvailabilityOverride.findAll({ where: { doctorId, localDate: { [Op.ne]: date } }, transaction });
			const conflicts = await AvailabilityService.bookingsOutside(doctorId, rules, others, transaction, date);
			if (conflicts.length) {
				return fail(409, "Going back to the weekly hours would remove a time that already has a booking.", { code: "SLOT_HAS_BOOKING", appointments: conflicts.slice(0, 10) });
			}
			await DoctorAvailabilityOverride.destroy({ where: { doctorId, localDate: date }, transaction });
			return { status: true, code: 200, message: "Day reset to your weekly hours", data: { date } };
		});
	}

	/** Same number for the same doctor on every server, so edits by one doctor are serialised (and nobody else is held up). */
	private static lockKey(doctorId: number): number {
		return 41_000_000 + (doctorId % 1_000_000);
	}

	/**
	 * Booking, rescheduling and the doctor's own hour changes all take this per-consultant lock first (always BEFORE any row lock), so a
	 * time cannot be booked in the same instant the consultant removes it. The lock is released when the transaction ends.
	 */
	static async lockDoctor(doctorId: number, transaction: Transaction): Promise<void> {
		await Appointment.sequelize!.query(`SELECT pg_advisory_xact_lock(:key)`, { replacements: { key: AvailabilityService.lockKey(doctorId) }, transaction });
	}

	/** Future active bookings that the proposed rules + overrides would no longer offer. Optionally only one day. */
	private static async bookingsOutside(
		doctorId: number,
		rules: RuleLike[],
		overrides: OverrideLike[],
		transaction: Transaction,
		onlyDate?: string
	): Promise<Array<{ id: number; bookingCode: string | null; startsAt: string }>> {
		const zone = DEFAULT_TIMEZONE;
		const now = new Date();
		const booked = await Appointment.findAll({
			where: {
				medicId: doctorId,
				scheduleDate: { [Op.gte]: now },
				// an unpaid hold that is still running counts too: the patient may be paying for that very time right now
				status: { [Op.in]: ["awaiting_payment", "pending", "confirmed", "checked_in", "in_progress"] },
				endsAt: { [Op.ne]: null },
				[Op.or]: [{ status: { [Op.ne]: "awaiting_payment" } }, { holdExpiresAt: { [Op.gt]: now } }],
			},
			attributes: ["id", "bookingCode", "scheduleDate", "durationMinutes"],
			transaction,
			limit: 2000,
		});

		const overrideByDate = new Map(overrides.map((item) => [item.localDate, item]));
		const outside: Array<{ id: number; bookingCode: string | null; startsAt: string }> = [];
		for (const appointment of booked) {
			const local = toLocal(appointment.scheduleDate, zone);
			const dateKey = local.toFormat("yyyy-LL-dd");
			if (onlyDate && dateKey !== onlyDate) continue;
			const startMinute = local.hour * 60 + local.minute;
			const starts = daySlotStarts(rules, overrideByDate.get(dateKey), weekdayOf(local), cfg().slotMinutes);
			if (!starts.includes(startMinute)) outside.push({ id: appointment.id, bookingCode: appointment.bookingCode, startsAt: appointment.scheduleDate.toISOString() });
		}
		return outside;
	}

	// ---------------------------------------------------------------------------------------------------------------- reading (patient side)

	/**
	 * Free slots for one doctor between two local dates (inclusive), at most 31 days. A slot is free when the doctor offers it,
	 * it is not earlier than now + the minimum lead, not later than now + the booking horizon, and nothing active overlaps it.
	 * A hold that has run out counts as free, so this never depends on a background job having run.
	 */
	static async freeSlots(doctorId: number, fromDate: string, toDate: string, now: Date = new Date()): Promise<ApiResponse> {
		const zone = DEFAULT_TIMEZONE;
		const from = parseLocalDate(fromDate, zone);
		const to = parseLocalDate(toDate, zone);
		if (!from || !to) return fail(400, "from and to must be real calendar dates like 2026-12-07");
		if (to < from) return fail(400, "to must not be before from");
		const dayCount = Math.round(to.diff(from, "days").days) + 1;
		if (dayCount > MAX_WINDOW_DAYS) return fail(400, `Ask for at most ${MAX_WINDOW_DAYS} days at a time`);

		const days = await AvailabilityService.computeDays(doctorId, from, dayCount, now);
		return {
			status: true,
			code: 200,
			message: "Availability retrieved successfully",
			data: {
				timezone: zone,
				slotMinutes: cfg().slotMinutes,
				days: days.filter((day) => day.slots.length > 0).map((day) => ({ date: day.date, slots: day.slots })),
			},
		};
	}

	/** One entry per day of a month with how many slots are free, so the app can grey out days with none. */
	static async monthCalendar(doctorId: number, month: string, now: Date = new Date()): Promise<ApiResponse> {
		const zone = DEFAULT_TIMEZONE;
		const first = parseLocalMonth(month, zone);
		if (!first) return fail(400, "month must look like 2026-12");
		const days = await AvailabilityService.computeDays(doctorId, first, first.daysInMonth!, now);
		return {
			status: true,
			code: 200,
			message: "Availability calendar retrieved successfully",
			data: { timezone: zone, month, days: days.map((day) => ({ date: day.date, freeSlots: day.slots.length })) },
		};
	}

	/** Whether this exact start is a free slot right now (used by booking and reschedule). */
	static async isSlotFree(doctorId: number, startsAt: Date, durationMinutes: number, now: Date = new Date(), ignoreAppointmentId?: number, transaction?: Transaction): Promise<{ ok: boolean; reason?: string; code?: string }> {
		const zone = DEFAULT_TIMEZONE;
		const local = toLocal(startsAt, zone);
		if (durationMinutes !== cfg().slotMinutes) return { ok: false, reason: "Unsupported duration" };
		const day = local.startOf("day");
		const days = await AvailabilityService.computeDays(doctorId, day, 1, now, ignoreAppointmentId, transaction);
		const wanted = startsAt.toISOString();
		const found = days[0]?.slots.some((slot) => new Date(slot.startsAt).toISOString() === wanted);
		if (found) return { ok: true };
		const why = await AvailabilityService.explainUnavailable(doctorId, startsAt, now, ignoreAppointmentId, transaction);
		return { ok: false, reason: why.reason, code: why.code };
	}

	/** Why a time cannot be booked, in words a patient can act on. Only called after the time was found not to be free. */
	private static async explainUnavailable(doctorId: number, startsAt: Date, now: Date, ignoreAppointmentId?: number, transaction?: Transaction): Promise<{ reason: string; code: string }> {
		const zone = DEFAULT_TIMEZONE;
		const shown = (date: Date) => toLocal(date, zone).toFormat("d LLL yyyy, HH:mm");
		if (startsAt.getTime() <= now.getTime()) return { code: "SLOT_PAST", reason: "That time has already passed. Please choose a time in the future." };

		const earliest = addMinutes(now, cfg().minLeadMinutes);
		if (startsAt < earliest) {
			const lead = cfg().minLeadMinutes;
			const leadText = lead >= 60 && lead % 60 === 0 ? `${lead / 60} hour${lead === 60 ? "" : "s"}` : `${lead} minutes`;
			return { code: "SLOT_TOO_SOON", reason: `Appointments must be booked at least ${leadText} ahead. The earliest time you can pick right now is ${shown(earliest)} (Lagos time).` };
		}
		if (cfg().maxAdvanceDays > 0 && startsAt.getTime() > now.getTime() + cfg().maxAdvanceDays * 24 * 3600 * 1000) {
			return { code: "SLOT_TOO_FAR", reason: `You can book up to ${cfg().maxAdvanceDays} days ahead. Please choose an earlier date.` };
		}

		const local = toLocal(startsAt, zone);
		const day = local.startOf("day");
		const dateKey = day.toFormat("yyyy-LL-dd");
		const [rules, override] = await Promise.all([
			DoctorAvailabilityRule.findAll({ where: { doctorId }, raw: true, transaction }) as unknown as Promise<RuleLike[]>,
			DoctorAvailabilityOverride.findOne({ where: { doctorId, localDate: dateKey }, raw: true, transaction }) as unknown as Promise<OverrideLike | null>,
		]);
		const starts = daySlotStarts(rules, override, weekdayOf(day), cfg().slotMinutes);
		const minute = local.hour * 60 + local.minute;
		const dayName = local.toFormat("cccc d LLL");
		if (override?.closed) return { code: "SLOT_DAY_CLOSED", reason: `The doctor is not taking appointments on ${dayName}. Please pick another day.` };
		if (!starts.length) return { code: "SLOT_DAY_OFF", reason: `The doctor does not take appointments on ${local.toFormat("cccc")}s. Please pick another day.` };
		if (!starts.includes(minute)) {
			const first = formatClock(starts[0]);
			const last = formatClock(starts[starts.length - 1] + cfg().slotMinutes);
			if (minute > starts[0] && minute < starts[starts.length - 1]) {
				return { code: "SLOT_OFF_GRID", reason: `Appointments start at fixed times that day: ${starts.slice(0, 8).map(formatClock).join(", ")}${starts.length > 8 ? " and later" : ""}. Please choose one of them.` };
			}
			return { code: "SLOT_OUTSIDE_HOURS", reason: `The doctor takes appointments from ${first} to ${last} on ${dayName}. Please choose a time in that range.` };
		}
		// A real slot that is not free: someone holds or has booked it
		return { code: "SLOT_TAKEN", reason: "Someone else has just booked that time. Please choose another time." };
	}

	/** Never throws on an empty doctor: no rules means no slots. */
	private static async computeDays(doctorId: number, firstDay: DateTime, dayCount: number, now: Date, ignoreAppointmentId?: number, transaction?: Transaction): Promise<Array<{ date: string; slots: Slot[] }>> {
		const batch = await AvailabilityService.computeBatch([doctorId], firstDay, dayCount, now, ignoreAppointmentId, transaction);
		return batch.get(doctorId) || [];
	}

	/**
	 * The free slots of several consultants over the same days, in THREE queries however many consultants there are (rules, day changes,
	 * bookings), then worked out in memory. The single-consultant reads use this too, so there is one way of deciding what is free.
	 */
	static async computeBatch(doctorIds: number[], firstDay: DateTime, dayCount: number, now: Date, ignoreAppointmentId?: number, transaction?: Transaction): Promise<Map<number, Array<{ date: string; slots: Slot[] }>>> {
		const slotMinutes = cfg().slotMinutes;
		const lastDay = firstDay.plus({ days: dayCount - 1 });
		const windowStart = localToInstant(firstDay, 0);
		const windowEnd = localToInstant(lastDay.plus({ days: 1 }), 0);
		const earliest = addMinutes(now, cfg().minLeadMinutes);
		// 0 means no limit; only a positive APPOINTMENT_MAX_ADVANCE_DAYS limits how far ahead a time can be booked
		const latest = cfg().maxAdvanceDays > 0 ? new Date(now.getTime() + cfg().maxAdvanceDays * 24 * 3600 * 1000) : null;
		const result = new Map<number, Array<{ date: string; slots: Slot[] }>>();
		if (!doctorIds.length) return result;

		const [rules, overrides, booked] = await Promise.all([
			DoctorAvailabilityRule.findAll({ where: { doctorId: { [Op.in]: doctorIds } }, raw: true, transaction }) as unknown as Promise<Array<RuleLike & { doctorId: number }>>,
			DoctorAvailabilityOverride.findAll({
				where: { doctorId: { [Op.in]: doctorIds }, localDate: { [Op.between]: [firstDay.toFormat("yyyy-LL-dd"), lastDay.toFormat("yyyy-LL-dd")] } },
				raw: true,
				transaction,
			}) as unknown as Promise<Array<OverrideLike & { doctorId: number }>>,
			Appointment.findAll({
				where: {
					medicId: { [Op.in]: doctorIds },
					endsAt: { [Op.gt]: windowStart },
					scheduleDate: { [Op.lt]: windowEnd },
					status: { [Op.in]: ["awaiting_payment", "pending", "confirmed", "checked_in", "in_progress"] },
					...(ignoreAppointmentId ? { id: { [Op.ne]: ignoreAppointmentId } } : {}),
					// an unpaid hold that has run out no longer blocks the slot
					[Op.or]: [{ status: { [Op.ne]: "awaiting_payment" } }, { holdExpiresAt: { [Op.gt]: now } }],
				},
				attributes: ["medicId", "scheduleDate", "endsAt"],
				raw: true,
				transaction,
			}) as unknown as Promise<Array<{ medicId: number; scheduleDate: Date; endsAt: Date }>>,
		]);

		const group = <T extends { doctorId?: number; medicId?: number }>(rows: T[]) => {
			const map = new Map<number, T[]>();
			for (const row of rows) {
				const key = (row.doctorId ?? row.medicId) as number;
				if (!map.has(key)) map.set(key, []);
				map.get(key)!.push(row);
			}
			return map;
		};
		const rulesBy = group(rules as any[]);
		const overridesBy = group(overrides as any[]);
		const bookedBy = group(booked as any[]);

		for (const doctorId of doctorIds) {
			const doctorRules = (rulesBy.get(doctorId) || []) as RuleLike[];
			const overrideByDate = new Map(((overridesBy.get(doctorId) || []) as OverrideLike[]).map((item) => [item.localDate, item]));
			const doctorBooked = (bookedBy.get(doctorId) || []) as Array<{ scheduleDate: Date; endsAt: Date }>;
			const days: Array<{ date: string; slots: Slot[] }> = [];
			for (let index = 0; index < dayCount; index += 1) {
				const day = firstDay.plus({ days: index });
				const dateKey = day.toFormat("yyyy-LL-dd");
				const starts = daySlotStarts(doctorRules, overrideByDate.get(dateKey), weekdayOf(day), slotMinutes);
				const slots: Slot[] = [];
				for (const minute of starts) {
					const startInstant = localToInstant(day, minute);
					const endInstant = addMinutes(startInstant, slotMinutes);
					if (startInstant < earliest || (latest && startInstant > latest)) continue;
					if (doctorBooked.some((row) => row.scheduleDate < endInstant && row.endsAt > startInstant)) continue;
					slots.push({ startsAt: startInstant.toISOString(), endsAt: endInstant.toISOString() });
				}
				days.push({ date: dateKey, slots });
			}
			result.set(doctorId, days);
		}
		return result;
	}

	/**
	 * Free times across all the consultants of one consultation type, for "no preference": each time with how many consultants are free then.
	 * At most 7 days, at most 60 consultants; the answer is the same for everyone and is kept for 30 seconds.
	 */
	static async freeSlotsForType(consultationType: string, fromDate: string, toDate: string, now: Date = new Date()): Promise<ApiResponse> {
		const zone = DEFAULT_TIMEZONE;
		const from = parseLocalDate(fromDate, zone);
		const to = parseLocalDate(toDate, zone);
		if (!from || !to) return fail(400, "from and to must be real calendar dates like 2026-12-07");
		if (to < from) return fail(400, "to must not be before from");
		const dayCount = Math.round(to.diff(from, "days").days) + 1;
		if (dayCount > 7) return fail(400, "Ask for at most 7 days at a time");
		if (!/^[a-z0-9-]{1,60}$/.test(consultationType)) return fail(400, "type is not a valid consultation type key");
		// Only real categories are looked up and kept: anything else has nobody to offer, and must not create cache entries
		if (!CONSULTATION_CATEGORIES.some((item) => item.key === consultationType)) {
			return { status: true, code: 200, message: "Availability retrieved successfully", data: { timezone: zone, slotMinutes: cfg().slotMinutes, consultantsConsidered: 0, days: [] } };
		}

		const data = await cached(`any-slots:${consultationType}:${fromDate}:${toDate}`, 30, async () => {
			const doctors = (await DoctorAvailabilityRule.sequelize!.query(
				`SELECT doctor_id FROM doctor_directory WHERE is_listed AND consultation_type_keys @> ARRAY[:type]::text[] ORDER BY rating_avg DESC, doctor_id LIMIT 60`,
				{ replacements: { type: consultationType }, type: QueryTypes.SELECT }
			)) as Array<{ doctor_id: number }>;
			const ids = doctors.map((row) => Number(row.doctor_id));
			const perDoctor = await AvailabilityService.computeBatch(ids, from, dayCount, now);
			const byDay = new Map<string, Map<string, { endsAt: string; consultants: number }>>();
			for (const days of perDoctor.values()) {
				for (const day of days) {
					if (!byDay.has(day.date)) byDay.set(day.date, new Map());
					const slotsOfDay = byDay.get(day.date)!;
					for (const slot of day.slots) {
						const existing = slotsOfDay.get(slot.startsAt);
						if (existing) existing.consultants += 1;
						else slotsOfDay.set(slot.startsAt, { endsAt: slot.endsAt, consultants: 1 });
					}
				}
			}
			return {
				timezone: zone,
				slotMinutes: cfg().slotMinutes,
				consultantsConsidered: ids.length,
				days: [...byDay.entries()]
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.map(([date, slotsOfDay]) => ({ date, slots: [...slotsOfDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([startsAt, info]) => ({ startsAt, endsAt: info.endsAt, consultants: info.consultants })) }))
					.filter((day) => day.slots.length > 0),
			};
		});
		return { status: true, code: 200, message: "Availability retrieved successfully", data };
	}
}
