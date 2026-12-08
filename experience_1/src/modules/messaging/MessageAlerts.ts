import { QueryTypes } from "sequelize";
import { DoctorNotificationsService } from "../notifications/DoctorNotifications.service";
import { PatientNotificationsService } from "../notifications/PatientNotifications.service";
import { Conversation } from "./Conversation.model";
import { PresenceService } from "./Presence.service";

const db = () => Conversation.sequelize!;
export class MessageAlerts {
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
		// The patient's bell gets one entry per unread stretch; the patient push job sends it to their phone
		await PatientNotificationsService.upsertMessageBurst({
			userId: input.recipientId,
			conversationId: input.conversationId,
			lastReadId: input.recipientLastReadId,
			senderName: input.senderName,
			senderImage: sender?.image || null,
			preview: input.preview,
			count: input.unreadAfter,
		});
	}
}
