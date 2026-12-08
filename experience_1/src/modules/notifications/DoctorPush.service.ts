import { QueryTypes } from "sequelize";
import { DoctorNotification } from "./DoctorNotification.model";
import { firebaseSender, isPushConfigured, PushSender } from "./FirebasePush";

const MAX_ATTEMPTS = 5;

export interface PushSummary {
	sent: number;
	skipped: number;
	failed: number;
}

/**
 * Turn waiting notifications into phone pushes. A notification is pushed once: it is claimed with SKIP LOCKED (two servers never take the same
 * row), then marked sent, skipped (push off, no phone registered, Firebase not set up) or, after repeated trouble, failed. A push problem never
 * touches the notification itself: it is still in the doctor's list.
 */
export const sendPendingDoctorPushes = async (batch = 50, sender: PushSender = firebaseSender, configured: boolean = isPushConfigured()): Promise<PushSummary> => {
	const sequelize = DoctorNotification.sequelize!;
	const summary: PushSummary = { sent: 0, skipped: 0, failed: 0 };

	await sequelize.transaction(async (t) => {
		const rows: any[] = await sequelize.query(
			`SELECT id, doctor_id, type, title, appointment_id, data, push_attempts FROM doctor_notifications
			  WHERE push_status IS NULL AND push_attempts < :max AND created_at > now() - interval '2 days'
			  ORDER BY id LIMIT :batch FOR UPDATE SKIP LOCKED`,
			{ replacements: { max: MAX_ATTEMPTS, batch }, type: QueryTypes.SELECT, transaction: t }
		);
		if (rows.length === 0) return;

		const doctorIds = [...new Set(rows.map((r) => Number(r.doctor_id)))];
		const settings: any[] = await sequelize.query(`SELECT doctor_id, push_notifications_enabled FROM doctor_settings WHERE doctor_id IN (:doctorIds)`, { replacements: { doctorIds }, type: QueryTypes.SELECT, transaction: t });
		const enabled = new Map<number, boolean>(settings.map((s) => [Number(s.doctor_id), s.push_notifications_enabled !== false]));
		const devices: any[] = await sequelize.query(`SELECT doctor_id, device_token FROM doctor_device_tokens WHERE doctor_id IN (:doctorIds) AND is_active = true`, { replacements: { doctorIds }, type: QueryTypes.SELECT, transaction: t });
		const tokens = new Map<number, string[]>();
		for (const d of devices) tokens.set(Number(d.doctor_id), [...(tokens.get(Number(d.doctor_id)) || []), d.device_token]);

		const mark = async (id: number | string, status: string | null, attempts: number) =>
			sequelize.query(`UPDATE doctor_notifications SET push_status = :status, push_attempts = :attempts, pushed_at = CASE WHEN :status = 'sent' THEN now() ELSE pushed_at END WHERE id = :id`, { replacements: { id, status, attempts }, transaction: t });

		const dead: string[] = [];
		await Promise.all(
			rows.map(async (row): Promise<void> => {
				const doctorId = Number(row.doctor_id);
				const attempts = Number(row.push_attempts) + 1;
				if (!configured) return void (await mark(row.id, "skipped_unconfigured", attempts), summary.skipped++);
				if (enabled.get(doctorId) === false) return void (await mark(row.id, "skipped_disabled", attempts), summary.skipped++);
				const list = tokens.get(doctorId) || [];
				if (list.length === 0) return void (await mark(row.id, "skipped_no_device", attempts), summary.skipped++);
				try {
					const result = await sender(list, {
						title: "QuickMedic",
						body: row.title,
						data: { type: String(row.type), notificationId: String(row.id), ...(row.appointment_id ? { appointmentId: String(row.appointment_id) } : {}), ...(row.data?.conversationId ? { conversationId: String(row.data.conversationId) } : {}) },
						collapseKey: row.data?.conversationId ? String(row.data.conversationId) : undefined,
					});
					dead.push(...result.invalidTokens);
					if (result.successCount > 0 || !result.retryable) return void (await mark(row.id, result.successCount > 0 ? "sent" : "skipped_no_device", attempts), result.successCount > 0 ? summary.sent++ : summary.skipped++);
					throw new Error("Firebase could not deliver the push");
				} catch (error) {
					const final = attempts >= MAX_ATTEMPTS;
					await mark(row.id, final ? "failed" : null, attempts);
					if (final) summary.failed += 1;
					console.error(`[DoctorPush] notification ${row.id}: ${(error as Error).message}`);
				}
			})
		);
		if (dead.length > 0) await sequelize.query(`UPDATE doctor_device_tokens SET is_active = false WHERE device_token IN (:dead)`, { replacements: { dead: [...new Set(dead)] }, transaction: t });
	});
	return summary;
};

/**
 * "Your consultation is 15 minutes away" and "begins in 5 minutes". Looks for confirmed consultations about to start; the unique key on the
 * notification makes a second run (or a second server) a no-op. A reminder that is already too late is not sent.
 */
export const createConsultationReminders = async (now: Date = new Date()): Promise<{ reminders: number }> => {
	const sequelize = DoctorNotification.sequelize!;
	const rows: any[] = await sequelize.query(
		`SELECT a.id, a.medic_id, a.appointment_booked_by, a.patient_name, a.schedule_date, trim(concat(d.first_name, ' ', d.last_name)) AS doctor_name, coalesce(nullif(up.profile_image, ''), nullif(u.profile_picture, '')) AS image,
		        (a.schedule_date > CAST(:now AS timestamptz) + interval '5 minutes') AS fifteen
		   FROM appointments a
		   LEFT JOIN users u ON u.id = a.appointment_booked_by
		   LEFT JOIN users d ON d.id = a.medic_id
		   LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by
		  WHERE a.status = 'confirmed' AND a.schedule_date > CAST(:now AS timestamptz) AND a.schedule_date <= CAST(:now AS timestamptz) + interval '15 minutes'
		  LIMIT 500`,
		{ replacements: { now }, type: QueryTypes.SELECT }
	);
	const { DoctorNotificationsService } = await import("./DoctorNotifications.service");
	const { PatientNotificationsService } = await import("./PatientNotifications.service");
	let reminders = 0;
	for (const row of rows) {
		const name = row.patient_name || "your patient";
		const created = await DoctorNotificationsService.create({
			doctorId: Number(row.medic_id),
			type: row.fifteen ? "reminder_15" : "reminder_5",
			title: row.fifteen ? `Your Consultation with ${name} is 15mins away` : `Your appointment with ${name} begins in 5 minutes.`,
			dedupeKey: `${row.fifteen ? "r15" : "r5"}:${row.id}:${new Date(row.schedule_date).getTime()}`,
			appointmentId: Number(row.id),
			actorName: row.patient_name || null,
			actorImage: row.image || null,
		});
		if (created) reminders += 1;
		// The patient hears about the same consultation, with the doctor's name
		if (row.appointment_booked_by) {
			const doctor = row.doctor_name ? `Dr ${row.doctor_name}` : "your consultant";
			await PatientNotificationsService.createQuietly({
				userId: Number(row.appointment_booked_by),
				type: row.fifteen ? "reminder_15" : "reminder_5",
				title: row.fifteen ? `Your consultation with ${doctor} is 15 minutes away` : `Your consultation with ${doctor} begins in 5 minutes`,
				dedupeKey: `r${row.fifteen ? "15" : "5"}:${row.id}:${new Date(row.schedule_date).getTime()}`,
				appointmentId: Number(row.id),
				actorName: row.doctor_name || null,
			});
		}
	}
	return { reminders };
};
