import { QueryTypes } from "sequelize";
import { getRedisClient } from "../../utils/redisInit";
import { DoctorNotificationsService } from "../notifications/DoctorNotifications.service";
import { firebaseSender, isPushConfigured, PushSender } from "../notifications/FirebasePush";
import { Conversation } from "./Conversation.model";
import { PresenceService } from "./Presence.service";

const db = () => Conversation.sequelize!;
const memo = new Map<string, number>();

/** True the first time a key is seen within `ttlSeconds` (Redis when available, otherwise this server's memory). */
const firstWithin = async (key: string, ttlSeconds: number): Promise<boolean> => {
	const redis = getRedisClient();
	if (redis) {
		try {
			return (await redis.set(key, "1", { NX: true, EX: ttlSeconds })) === "OK";
		} catch (error) {
			console.error("[MessageAlerts] redis failed, using memory:", (error as Error).message);
		}
	}
	const now = Date.now();
	for (const [k, until] of memo) if (until < now) memo.delete(k);
	if ((memo.get(key) || 0) > now) return false;
	memo.set(key, now + ttlSeconds * 1000);
	return true;
};

export class MessageAlerts {
	/** Replaced by tests so nothing is sent to Firebase from a test */
	static sender: PushSender = firebaseSender;
	static isConfigured: () => boolean = isPushConfigured;

	/**
	 * A message was saved for someone. If they are looking at the app they already got it live and nothing more is needed. Otherwise:
	 * a doctor gets ONE bell entry per unread stretch (which the push job then sends to their phone), and a patient gets one push per
	 * unread stretch. More messages in the same stretch update the count quietly instead of buzzing again.
	 */
	static async afterSend(input: { conversationId: string; recipientId: number; recipientSide: "doctor" | "patient"; senderName: string; preview: string; unreadAfter: number; recipientLastReadId: number; senderId: number }): Promise<void> {
		if (await PresenceService.isForeground(input.recipientId)) return;
		const [sender]: any[] = await db().query(
			`SELECT coalesce(nullif(up.profile_image, ''), nullif(dp.profile_image, ''), nullif(u.profile_picture, '')) AS image
			   FROM users u LEFT JOIN user_profiles up ON up.user_id = u.id LEFT JOIN doctor_profiles dp ON dp.user_id = u.id WHERE u.id = :id`,
			{ replacements: { id: input.senderId }, type: QueryTypes.SELECT }
		);
		if (input.recipientSide === "doctor") {
			await DoctorNotificationsService.upsertMessageBurst({
				doctorId: input.recipientId,
				conversationId: input.conversationId,
				lastReadId: input.recipientLastReadId,
				senderName: input.senderName,
				senderImage: sender?.image || null,
				preview: input.preview,
				count: input.unreadAfter,
			});
			return;
		}
		if (!(await firstWithin(`chat:pushed:${input.recipientId}:${input.conversationId}:${input.recipientLastReadId}`, 6 * 3600))) return;
		await this.pushToPatient(input.recipientId, { title: input.senderName, body: input.preview, data: { type: "new_message", conversationId: input.conversationId }, collapseKey: input.conversationId });
	}

	static async pushToPatient(userId: number, message: { title: string; body: string; data: Record<string, string>; collapseKey: string }): Promise<void> {
		if (process.env.PUSH_ENABLED === "false" || !this.isConfigured()) return;
		const devices: any[] = await db().query(`SELECT device_token FROM user_device_tokens WHERE user_id = :userId AND is_active`, { replacements: { userId }, type: QueryTypes.SELECT });
		if (devices.length === 0) return;
		const tokens = devices.map((d) => d.device_token);
		const result = await this.sender(tokens, message);
		if (result.invalidTokens.length > 0) await db().query(`UPDATE user_device_tokens SET is_active = false WHERE device_token IN (:dead)`, { replacements: { dead: result.invalidTokens } });
	}
}
