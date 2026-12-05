import { DateTime } from "luxon";
import { QueryTypes } from "sequelize";
import { DEFAULT_TIMEZONE } from "../appointment/appointment-time";
import { DoctorNotification } from "../notifications/DoctorNotification.model";

const db = () => DoctorNotification.sequelize!;
const DAY_MS = 24 * 3600 * 1000;
// Appointments that count as real consultations for the doctor: paid, and not cancelled, declined or expired
const LIVE_STATUSES = ["pending", "confirmed", "in_progress", "completed"];

export interface Trend {
	percent: number | null;
	direction: "up" | "down" | "flat";
}

/** This week against last week. With no earlier activity there is nothing to compare, so percent is null (never Infinity or NaN). */
export const trendOf = (current: number, previous: number): Trend => {
	if (current === previous) return { percent: previous === 0 ? null : 0, direction: "flat" };
	if (previous === 0) return { percent: null, direction: current > previous ? "up" : "down" };
	const percent = Math.round(((current - previous) / previous) * 100);
	return { percent: Math.abs(percent), direction: current > previous ? "up" : "down" };
};

const n = (value: unknown) => Number(value ?? 0);

// Requests for the same doctor's dashboard that arrive while one is being worked out share its answer (nothing is kept afterwards, so it is never stale)
const inFlight = new Map<number, Promise<any>>();

export class DoctorHomeService {
	static dashboard(doctorId: number, now?: Date) {
		if (now) return this.buildDashboard(doctorId, now);
		const running = inFlight.get(doctorId);
		if (running) return running;
		const work = this.buildDashboard(doctorId, new Date()).finally(() => inFlight.delete(doctorId));
		inFlight.set(doctorId, work);
		return work;
	}

	private static async buildDashboard(doctorId: number, now: Date) {
		const week1 = new Date(now.getTime() - 7 * DAY_MS);
		const week2 = new Date(now.getTime() - 14 * DAY_MS);
		const q = (sql: string, replacements: Record<string, unknown> = {}) => db().query(sql, { replacements: { doctorId, now, week1, week2, ...replacements }, type: QueryTypes.SELECT }) as Promise<any[]>;

		const [[who], [earned], [done], [counts], next, unread] = await Promise.all([
			q(`SELECT u.first_name, u.last_name, coalesce(nullif(dp.profile_image, ''), nullif(u.profile_picture, '')) AS image
			     FROM users u LEFT JOIN doctor_profiles dp ON dp.user_id = u.id WHERE u.id = :doctorId`),
			q(`SELECT coalesce(sum(amount_kobo), 0)::bigint AS total,
			          coalesce(sum(amount_kobo) FILTER (WHERE created_at >= :week1), 0)::bigint AS current,
			          coalesce(sum(amount_kobo) FILTER (WHERE created_at >= :week2 AND created_at < :week1), 0)::bigint AS previous
			     FROM doctor_earnings WHERE doctor_id = :doctorId AND status <> 'reversed'`),
			q(`SELECT count(*)::int AS total,
			          count(*) FILTER (WHERE completed_at >= :week1)::int AS current,
			          count(*) FILTER (WHERE completed_at >= :week2 AND completed_at < :week1)::int AS previous
			     FROM appointments WHERE medic_id = :doctorId AND status = 'completed'`),
			q(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS requests,
			          count(DISTINCT (appointment_booked_by, lower(patient_name))) FILTER (WHERE status IN ('pending','confirmed','in_progress','completed'))::int AS patients
			     FROM appointments WHERE medic_id = :doctorId`),
			q(`SELECT a.id, a.status, a.schedule_date, a.patient_name, a.consultation_type, coalesce(ct.name, a.consultation_type) AS type_name,
			          coalesce(nullif(up.profile_image, ''), nullif(pu.profile_picture, '')) AS image
			     FROM appointments a
			     LEFT JOIN consultation_types ct ON ct.key = a.consultation_type
			     LEFT JOIN users pu ON pu.id = a.appointment_booked_by
			     LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by
			    WHERE a.medic_id = :doctorId AND a.status IN ('confirmed', 'in_progress') AND coalesce(a.ends_at, a.schedule_date + interval '1 hour') > :now
			    ORDER BY a.schedule_date, a.id LIMIT 1`),
			db().query(`SELECT count(*)::int AS n FROM doctor_notifications WHERE doctor_id = :doctorId AND read_at IS NULL`, { replacements: { doctorId }, type: QueryTypes.SELECT }) as Promise<any[]>,
		]);
		if (!who) return { status: false, code: 404, message: "Doctor not found" };

		const appt = next[0];
		return {
			status: true,
			code: 200,
			message: "Dashboard retrieved successfully",
			data: {
				doctor: { firstName: who.first_name, lastName: who.last_name, image: who.image || null },
				unreadNotifications: n(unread[0]?.n),
				nextAppointment: appt
					? { id: n(appt.id), status: appt.status, startsAt: new Date(appt.schedule_date).toISOString(), patientName: appt.patient_name || "Patient", patientImage: appt.image || null, consultationType: appt.type_name || appt.consultation_type }
					: null,
				appointmentRequests: n(counts?.requests),
				patients: n(counts?.patients),
				practiceSummary: {
					totalEarned: { amountKobo: n(earned.total), trend: trendOf(n(earned.current), n(earned.previous)) },
					totalConsultations: { count: n(done.total), trend: trendOf(n(done.current), n(done.previous)) },
				},
				// Filled in when remote monitoring is built
				remoteMonitoring: { available: false, patients: [] as unknown[], alert: null as unknown },
			},
		};
	}

	/** A calendar year in the doctor's time zone, as [start, end) instants. */
	private static yearBounds(year: number) {
		const start = DateTime.fromObject({ year, month: 1, day: 1 }, { zone: DEFAULT_TIMEZONE });
		return { start: start.toJSDate(), end: start.plus({ years: 1 }).toJSDate() };
	}

	private static months(rows: any[], pick: (row: any) => Record<string, number>) {
		const byMonth = new Map<number, any>(rows.map((r) => [n(r.m), r]));
		return Array.from({ length: 12 }, (_, i) => ({ month: i + 1, ...pick(byMonth.get(i + 1) || {}) }));
	}

	static async earnings(doctorId: number, year: number, now: Date = new Date()) {
		const { start, end } = this.yearBounds(year);
		const week1 = new Date(now.getTime() - 7 * DAY_MS);
		const week2 = new Date(now.getTime() - 14 * DAY_MS);
		const [rows, [totals]]: [any[], any[]] = await Promise.all([
			db().query(
				`SELECT extract(month FROM created_at AT TIME ZONE :tz)::int AS m, sum(amount_kobo)::bigint AS kobo
				   FROM doctor_earnings WHERE doctor_id = :doctorId AND status <> 'reversed' AND created_at >= :start AND created_at < :end GROUP BY 1`,
				{ replacements: { doctorId, start, end, tz: DEFAULT_TIMEZONE }, type: QueryTypes.SELECT }
			) as Promise<any[]>,
			db().query(
				`SELECT coalesce(sum(amount_kobo), 0)::bigint AS total,
				        coalesce(sum(amount_kobo) FILTER (WHERE created_at >= :week1), 0)::bigint AS current,
				        coalesce(sum(amount_kobo) FILTER (WHERE created_at >= :week2 AND created_at < :week1), 0)::bigint AS previous,
				        coalesce(sum(amount_kobo) FILTER (WHERE created_at < :start), 0)::bigint AS opening
				   FROM doctor_earnings WHERE doctor_id = :doctorId AND status <> 'reversed'`,
				{ replacements: { doctorId, week1, week2, start }, type: QueryTypes.SELECT }
			) as Promise<any[]>,
		]);
		let running = n(totals.opening);
		const months = this.months(rows, (r) => ({ amountKobo: n(r.kobo) })).map((m: any) => ({ ...m, cumulativeKobo: (running += m.amountKobo) }));
		return { status: true, code: 200, message: "Earnings analytics retrieved successfully", data: { year, totalKobo: n(totals.total), openingKobo: n(totals.opening), trend: trendOf(n(totals.current), n(totals.previous)), months } };
	}

	static async consultations(doctorId: number, year: number, now: Date = new Date()) {
		const { start, end } = this.yearBounds(year);
		const week1 = new Date(now.getTime() - 7 * DAY_MS);
		const week2 = new Date(now.getTime() - 14 * DAY_MS);
		const [rows, [totals]]: [any[], any[]] = await Promise.all([
			db().query(
				`SELECT extract(month FROM completed_at AT TIME ZONE :tz)::int AS m, count(*)::int AS c FROM appointments
				  WHERE medic_id = :doctorId AND status = 'completed' AND completed_at >= :start AND completed_at < :end GROUP BY 1`,
				{ replacements: { doctorId, start, end, tz: DEFAULT_TIMEZONE }, type: QueryTypes.SELECT }
			) as Promise<any[]>,
			db().query(
				`SELECT count(*)::int AS total, count(*) FILTER (WHERE completed_at >= :week1)::int AS current,
				        count(*) FILTER (WHERE completed_at >= :week2 AND completed_at < :week1)::int AS previous
				   FROM appointments WHERE medic_id = :doctorId AND status = 'completed'`,
				{ replacements: { doctorId, week1, week2 }, type: QueryTypes.SELECT }
			) as Promise<any[]>,
		]);
		return { status: true, code: 200, message: "Consultation analytics retrieved successfully", data: { year, total: n(totals.total), trend: trendOf(n(totals.current), n(totals.previous)), months: this.months(rows, (r) => ({ count: n(r.c) })) } };
	}

	/** A patient is "returning" from their second completed consultation with this doctor onwards. */
	static async returningPatients(doctorId: number, year: number, now: Date = new Date()) {
		const { start, end } = this.yearBounds(year);
		const week1 = new Date(now.getTime() - 7 * DAY_MS);
		const week2 = new Date(now.getTime() - 14 * DAY_MS);
		const visits = `WITH v AS (
			SELECT appointment_booked_by AS b, lower(patient_name) AS p, completed_at,
			       row_number() OVER (PARTITION BY appointment_booked_by, lower(patient_name) ORDER BY completed_at, id) AS rn
			  FROM appointments WHERE medic_id = :doctorId AND status = 'completed' AND completed_at IS NOT NULL)`;
		const [rows, [totals]]: [any[], any[]] = await Promise.all([
			db().query(`${visits} SELECT extract(month FROM completed_at AT TIME ZONE :tz)::int AS m, count(DISTINCT (b, p))::int AS c FROM v WHERE rn > 1 AND completed_at >= :start AND completed_at < :end GROUP BY 1`, { replacements: { doctorId, start, end, tz: DEFAULT_TIMEZONE }, type: QueryTypes.SELECT }) as Promise<any[]>,
			db().query(`${visits} SELECT count(DISTINCT (b, p)) FILTER (WHERE rn > 1)::int AS total, count(*) FILTER (WHERE rn > 1 AND completed_at >= :week1)::int AS current, count(*) FILTER (WHERE rn > 1 AND completed_at >= :week2 AND completed_at < :week1)::int AS previous FROM v`, { replacements: { doctorId, week1, week2 }, type: QueryTypes.SELECT }) as Promise<any[]>,
		]);
		return {
			status: true,
			code: 200,
			message: "Returning patient analytics retrieved successfully",
			// Remote monitoring patients are not built yet, so that series is always zero
			data: { year, total: n(totals.total), trend: trendOf(n(totals.current), n(totals.previous)), months: this.months(rows, (r) => ({ regular: n(r.c), remoteMonitoring: 0, total: n(r.c) })) },
		};
	}

	/** Appointments this Lagos week by weekday (Monday first), the month so far, and this week against last week. */
	static async appointments(doctorId: number, now: Date = new Date()) {
		const local = DateTime.fromJSDate(now, { zone: DEFAULT_TIMEZONE });
		const weekStart = local.startOf("week");
		const lastWeekStart = weekStart.minus({ weeks: 1 });
		const monthStart = local.startOf("month");
		const rows: any[] = await db().query(
			`SELECT extract(isodow FROM schedule_date AT TIME ZONE :tz)::int AS d, count(*)::int AS c FROM appointments
			  WHERE medic_id = :doctorId AND status IN (:live) AND schedule_date >= :weekStart AND schedule_date < :weekEnd GROUP BY 1`,
			{ replacements: { doctorId, live: LIVE_STATUSES, tz: DEFAULT_TIMEZONE, weekStart: weekStart.toJSDate(), weekEnd: weekStart.plus({ weeks: 1 }).toJSDate() }, type: QueryTypes.SELECT }
		);
		const [totals]: any[] = await db().query(
			`SELECT count(*) FILTER (WHERE schedule_date >= :monthStart AND schedule_date < :monthEnd)::int AS month,
			        count(*) FILTER (WHERE schedule_date >= :lastWeekStart AND schedule_date < :weekStart)::int AS last_week
			   FROM appointments WHERE medic_id = :doctorId AND status IN (:live) AND schedule_date >= :from`,
			{ replacements: { doctorId, live: LIVE_STATUSES, monthStart: monthStart.toJSDate(), monthEnd: monthStart.plus({ months: 1 }).toJSDate(), lastWeekStart: lastWeekStart.toJSDate(), weekStart: weekStart.toJSDate(), from: DateTime.min(monthStart, lastWeekStart).toJSDate() }, type: QueryTypes.SELECT }
		);
		const byDay = new Map<number, number>(rows.map((r) => [n(r.d), n(r.c)]));
		const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
		const days = names.map((label, i) => ({ day: i + 1, label, date: weekStart.plus({ days: i }).toISODate(), count: byDay.get(i + 1) || 0 }));
		const week = days.reduce((sum, d) => sum + d.count, 0);
		return {
			status: true,
			code: 200,
			message: "Appointment analytics retrieved successfully",
			data: { weekStart: weekStart.toISODate(), weekTotal: week, monthTotal: n(totals.month), trend: trendOf(week, n(totals.last_week)), days },
		};
	}
}
