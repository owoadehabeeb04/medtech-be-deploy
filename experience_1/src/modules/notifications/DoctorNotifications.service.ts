import { QueryTypes, Transaction } from "sequelize";
import { DEFAULT_TIMEZONE, toLocal } from "../appointment/appointment-time";
import { DoctorNotification, DoctorNotificationType } from "./DoctorNotification.model";

const db = () => DoctorNotification.sequelize!;
const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
/** "Mar 7th, 2023 10:00am" in the doctor's time zone, as the design shows it */
export const friendlyWhen = (instant: Date | string): string => {
	const local = toLocal(new Date(instant), DEFAULT_TIMEZONE);
	return `${local.toFormat("LLL")} ${ordinal(local.day)}, ${local.toFormat("yyyy h:mma").toLowerCase()}`;
};

const NEW_WINDOW_MS = 24 * 3600 * 1000;
export const MAX_PAGE = 50;

export interface NotificationInput {
	doctorId: number;
	type: DoctorNotificationType;
	title: string;
	dedupeKey: string;
	appointmentId?: number | null;
	actorName?: string | null;
	actorImage?: string | null;
	data?: Record<string, any> | null;
}

const encodeCursor = (createdAt: Date, id: number) => Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");
const decodeCursor = (cursor?: string): { at: Date; id: number } | null => {
	if (!cursor) return null;
	try {
		const [iso, id] = Buffer.from(cursor, "base64url").toString().split("|");
		const at = new Date(iso);
		return Number.isNaN(at.getTime()) || !/^\d+$/.test(id) ? null : { at, id: Number(id) };
	} catch {
		return null;
	}
};

export class DoctorNotificationsService {
	/**
	 * Add one notification. Safe to call twice for the same event (the second call does nothing). Pass the transaction of the change that
	 * caused it when there is one, so the notification and the change commit together.
	 */
	static async create(input: NotificationInput, transaction?: Transaction): Promise<boolean> {
		const [rows]: any = await db().query(
			`INSERT INTO doctor_notifications (doctor_id, type, title, appointment_id, actor_name, actor_image, data, dedupe_key, push_attempts, created_at)
			 VALUES (:doctorId, :type, :title, :appointmentId, :actorName, :actorImage, CAST(:data AS jsonb), :dedupeKey, 0, now())
			 ON CONFLICT (doctor_id, dedupe_key) DO NOTHING RETURNING id`,
			{
				replacements: {
					doctorId: input.doctorId,
					type: input.type,
					title: input.title,
					appointmentId: input.appointmentId ?? null,
					actorName: input.actorName ?? null,
					actorImage: input.actorImage ?? null,
					data: input.data ? JSON.stringify(input.data) : null,
					dedupeKey: input.dedupeKey,
				},
				transaction,
			}
		);
		return Array.isArray(rows) ? rows.length > 0 : false;
	}

	/** Never lets a notification problem undo the thing that caused it (used after money has moved, outside any transaction). */
	static async createQuietly(input: NotificationInput): Promise<void> {
		try {
			await this.create(input);
		} catch (error) {
			console.error("[DoctorNotifications] could not record a notification:", (error as Error).message);
		}
	}

	/**
	 * Called inside recordAppointmentEvent, so a notification exists exactly when the appointment event exists. Only what the doctor needs to
	 * hear about: a new request, their own acceptance, a request nobody answered, and a patient cancelling or moving an appointment.
	 */
	static async fromAppointmentEvent(
		event: { id: number | string; appointmentId: number; type: string; actorType: string; data: Record<string, any> | null },
		transaction: Transaction
	): Promise<void> {
		const wanted =
			(event.type === "paid" && event.actorType === "patient") ||
			(event.type === "accepted" && event.actorType === "doctor") ||
			event.type === "auto_declined" ||
			(event.type === "cancelled" && event.actorType === "patient" && !event.data?.unpaid) ||
			(event.type === "rescheduled" && event.actorType === "patient");
		if (!wanted) return;

		const [appt]: any[] = await db().query(
			`SELECT a.medic_id, a.patient_name, a.schedule_date, coalesce(nullif(up.profile_image, ''), nullif(u.profile_picture, '')) AS image
			   FROM appointments a
			   LEFT JOIN users u ON u.id = a.appointment_booked_by
			   LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by
			  WHERE a.id = :id`,
			{ replacements: { id: event.appointmentId }, type: QueryTypes.SELECT, transaction }
		);
		if (!appt?.medic_id) return;

		const name = appt.patient_name || "A patient";
		const when = friendlyWhen(appt.schedule_date);
		let type: DoctorNotificationType;
		let title: string;
		switch (event.type) {
			case "paid":
				type = "new_request";
				title = `${name} has requested an appointment on ${when}`;
				break;
			case "accepted":
				type = "request_accepted";
				title = `You have accepted ${name}'s appointment for ${when}`;
				break;
			case "auto_declined":
				type = "request_expired";
				title = `You did not answer ${name}'s request for ${when} in time, so it was declined`;
				break;
			case "cancelled":
				type = "patient_cancelled";
				title = `${name} cancelled their appointment for ${when}`;
				break;
			default: {
				type = "patient_rescheduled";
				const to = event.data?.to ? friendlyWhen(event.data.to) : when;
				title = `${name} moved their appointment to ${to}`;
			}
		}
		await this.create(
			{ doctorId: Number(appt.medic_id), type, title, dedupeKey: `ev:${event.id}`, appointmentId: event.appointmentId, actorName: name, actorImage: appt.image || null },
			transaction
		);
	}

	/**
	 * One bell entry per stretch of unread messages in a conversation (the key includes the doctor's last-read marker, so reading starts a
	 * fresh stretch). Later messages in the stretch only change its wording and count; they are not pushed again.
	 */
	static async upsertMessageBurst(input: { doctorId: number; conversationId: string; lastReadId: number; senderName: string; senderImage: string | null; preview: string; count: number }): Promise<void> {
		const title = input.count > 1 ? `${input.senderName} sent ${input.count} new messages` : `${input.senderName}: ${input.preview}`;
		await db().query(
			`INSERT INTO doctor_notifications (doctor_id, type, title, actor_name, actor_image, data, dedupe_key, push_attempts, created_at)
			 VALUES (:doctorId, 'new_message', :title, :senderName, :senderImage, CAST(:data AS jsonb), :dedupeKey, 0, now())
			 ON CONFLICT (doctor_id, dedupe_key) DO UPDATE SET title = EXCLUDED.title, data = EXCLUDED.data`,
			{ replacements: { doctorId: input.doctorId, title, senderName: input.senderName, senderImage: input.senderImage, data: JSON.stringify({ conversationId: input.conversationId, count: input.count }), dedupeKey: `msg:${input.conversationId}:${input.lastReadId}` } }
		);
	}

	static async unreadCount(doctorId: number): Promise<number> {
		const [row]: any[] = await db().query(`SELECT count(*)::int AS n FROM doctor_notifications WHERE doctor_id = :doctorId AND read_at IS NULL`, { replacements: { doctorId }, type: QueryTypes.SELECT });
		return Number(row?.n || 0);
	}

	/** Newest first, a page at a time. "new" is the last 24 hours, "older" the rest; read says whether the doctor has opened it (shown in bold if not). */
	static async list(doctorId: number, query: { cursor?: string; limit?: number; unreadOnly?: boolean }, now: Date = new Date()) {
		const limit = Math.min(Math.max(Number(query.limit) || 20, 1), MAX_PAGE);
		const cursor = decodeCursor(query.cursor);
		if (query.cursor && !cursor) return { status: false, code: 400, message: "That page marker is not valid" };

		const rows: any[] = await db().query(
			`SELECT n.id, n.type, n.title, n.appointment_id, n.actor_name, n.actor_image, n.data, n.read_at, n.created_at, a.status AS appointment_status
			   FROM doctor_notifications n LEFT JOIN appointments a ON a.id = n.appointment_id
			  WHERE n.doctor_id = :doctorId
			    ${query.unreadOnly ? "AND n.read_at IS NULL" : ""}
			    ${cursor ? "AND (n.created_at, n.id) < (:at, :id)" : ""}
			  ORDER BY n.created_at DESC, n.id DESC
			  LIMIT :take`,
			{ replacements: { doctorId, at: cursor?.at, id: cursor?.id, take: limit + 1 }, type: QueryTypes.SELECT }
		);
		const page = rows.slice(0, limit);
		const items = page.map((row) => {
			const createdAt = new Date(row.created_at);
			return {
				id: Number(row.id),
				type: row.type,
				title: row.title,
				actorName: row.actor_name,
				actorImage: row.actor_image,
				appointmentId: row.appointment_id,
				conversationId: row.type === "new_message" ? row.data?.conversationId || null : null,
				read: !!row.read_at,
				group: now.getTime() - createdAt.getTime() < NEW_WINDOW_MS ? "new" : "older",
				// The Accept button: only while the request is still waiting for an answer
				action: row.type === "new_request" && row.appointment_status === "pending" ? { type: "accept_appointment", appointmentId: row.appointment_id } : null,
				createdAt: createdAt.toISOString(),
			};
		});
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Notifications retrieved successfully",
			data: { items, nextCursor: rows.length > limit && last ? encodeCursor(new Date(last.created_at), Number(last.id)) : null, unreadCount: await this.unreadCount(doctorId) },
		};
	}

	static async markRead(doctorId: number, id: number) {
		const [rows]: any = await db().query(`UPDATE doctor_notifications SET read_at = coalesce(read_at, now()) WHERE id = :id AND doctor_id = :doctorId RETURNING id`, { replacements: { id, doctorId } });
		if (!rows.length) return { status: false, code: 404, message: "We could not find that notification. It may have been removed." };
		return { status: true, code: 200, message: "Notification marked as read", data: { unreadCount: await this.unreadCount(doctorId) } };
	}

	static async markAllRead(doctorId: number) {
		const [, meta]: any = await db().query(`UPDATE doctor_notifications SET read_at = now() WHERE doctor_id = :doctorId AND read_at IS NULL`, { replacements: { doctorId } });
		return { status: true, code: 200, message: "All notifications marked as read", data: { marked: Number(meta?.rowCount || 0), unreadCount: 0 } };
	}

	/** Words for the two things a payout can do, used by the withdrawal service */
	static withdrawalText(kind: "success" | "failed", amountKobo: number, totalKobo: number, bankName: string): string {
		return kind === "success"
			? `Your withdrawal of ${naira(amountKobo)} to ${bankName} was successful`
			: `Your withdrawal of ${naira(amountKobo)} could not be completed. ${naira(totalKobo)} has been returned to your wallet`;
	}
}
