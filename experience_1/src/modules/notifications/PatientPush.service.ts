import { QueryTypes } from "sequelize";
import { firebaseSender, isPushConfigured, PushSender } from "./FirebasePush";
import { PatientNotification } from "./PatientNotification.model";
import type { PushSummary } from "./DoctorPush.service";

const MAX_ATTEMPTS = 5;

/**
 * Turn waiting patient notifications into phone pushes. Same rules as the doctor job: a row is claimed with SKIP LOCKED, pushed once, and marked
 * sent, skipped (push off, no phone, Firebase not set up) or failed after repeated trouble. A push problem never touches the notification itself.
 */
export const sendPendingPatientPushes = async (batch = 50, sender: PushSender = firebaseSender, configured: boolean = isPushConfigured()): Promise<PushSummary> => {
	const sequelize = PatientNotification.sequelize!;
	const summary: PushSummary = { sent: 0, skipped: 0, failed: 0 };

	await sequelize.transaction(async (t) => {
		const rows: any[] = await sequelize.query(
			`SELECT id, user_id, type, title, appointment_id, order_id, data, push_attempts FROM patient_notifications
			  WHERE push_status IS NULL AND push_attempts < :max AND created_at > now() - interval '2 days'
			  ORDER BY id LIMIT :batch FOR UPDATE SKIP LOCKED`,
			{ replacements: { max: MAX_ATTEMPTS, batch }, type: QueryTypes.SELECT, transaction: t }
		);
		if (rows.length === 0) return;

		const userIds = [...new Set(rows.map((r) => Number(r.user_id)))];
		const settings: any[] = await sequelize.query(`SELECT user_id, push_enabled FROM patient_notification_settings WHERE user_id IN (:userIds)`, { replacements: { userIds }, type: QueryTypes.SELECT, transaction: t });
		const enabled = new Map<number, boolean>(settings.map((s) => [Number(s.user_id), s.push_enabled !== false]));
		const devices: any[] = await sequelize.query(`SELECT user_id, device_token FROM user_device_tokens WHERE user_id IN (:userIds) AND is_active = true`, { replacements: { userIds }, type: QueryTypes.SELECT, transaction: t });
		const tokens = new Map<number, string[]>();
		for (const d of devices) tokens.set(Number(d.user_id), [...(tokens.get(Number(d.user_id)) || []), d.device_token]);

		const mark = async (id: number | string, status: string | null, attempts: number) =>
			sequelize.query(`UPDATE patient_notifications SET push_status = :status, push_attempts = :attempts, pushed_at = CASE WHEN :status = 'sent' THEN now() ELSE pushed_at END WHERE id = :id`, { replacements: { id, status, attempts }, transaction: t });

		const dead: string[] = [];
		await Promise.all(
			rows.map(async (row): Promise<void> => {
				const userId = Number(row.user_id);
				const attempts = Number(row.push_attempts) + 1;
				if (!configured) return void (await mark(row.id, "skipped_unconfigured", attempts), summary.skipped++);
				if (enabled.get(userId) === false) return void (await mark(row.id, "skipped_disabled", attempts), summary.skipped++);
				const list = tokens.get(userId) || [];
				if (list.length === 0) return void (await mark(row.id, "skipped_no_device", attempts), summary.skipped++);
				try {
					const result = await sender(list, {
						title: "QuickMedic",
						body: row.title,
						data: {
							type: String(row.type),
							notificationId: String(row.id),
							...(row.appointment_id ? { appointmentId: String(row.appointment_id) } : {}),
							...(row.order_id ? { orderId: String(row.order_id) } : {}),
							...(row.data?.conversationId ? { conversationId: String(row.data.conversationId) } : {}),
						},
						collapseKey: row.data?.conversationId ? String(row.data.conversationId) : row.appointment_id ? `appointment-${row.appointment_id}` : undefined,
					});
					dead.push(...result.invalidTokens);
					if (result.successCount > 0 || !result.retryable) return void (await mark(row.id, result.successCount > 0 ? "sent" : "skipped_no_device", attempts), result.successCount > 0 ? summary.sent++ : summary.skipped++);
					throw new Error("Firebase could not deliver the push");
				} catch (error) {
					const final = attempts >= MAX_ATTEMPTS;
					await mark(row.id, final ? "failed" : null, attempts);
					if (final) summary.failed += 1;
					console.error(`[PatientPush] notification ${row.id}: ${(error as Error).message}`);
				}
			})
		);
		if (dead.length > 0) await sequelize.query(`UPDATE user_device_tokens SET is_active = false WHERE device_token IN (:dead)`, { replacements: { dead: [...new Set(dead)] }, transaction: t });
	});
	return summary;
};
