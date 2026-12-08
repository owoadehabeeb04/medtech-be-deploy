import { QueryTypes, Transaction } from "sequelize";
import { publishToUser } from "../messaging/Realtime";
import { friendlyWhen, MAX_PAGE } from "./DoctorNotifications.service";
import { PatientNotification, PatientNotificationType } from "./PatientNotification.model";

const db = () => PatientNotification.sequelize!;
const naira = (kobo: number) => `₦${(Number(kobo) / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const NEW_WINDOW_MS = 24 * 3600 * 1000;

export interface PatientNotificationInput {
	userId: number;
	type: PatientNotificationType;
	title: string;
	dedupeKey: string;
	appointmentId?: number | null;
	orderId?: string | null;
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

/** What a phone needs to update its bell without asking again */
const announce = async (userId: number, row: { id: number | string; type: string; title: string }) => {
	try {
		publishToUser(userId, "notification:new", { id: Number(row.id), type: row.type, title: row.title, unreadCount: await PatientNotificationsService.unreadCount(userId) });
	} catch {
		// the list is the source of truth; a missed live event is caught up on the next open
	}
};

export class PatientNotificationsService {
	/**
	 * Add one notification. Safe to call twice for the same event (the second call does nothing). Pass the transaction of the change that
	 * caused it, so the notification and the change commit together; the live event goes out only after the commit.
	 */
	static async create(input: PatientNotificationInput, transaction?: Transaction): Promise<boolean> {
		const [rows]: any = await db().query(
			`INSERT INTO patient_notifications (user_id, type, title, appointment_id, order_id, actor_name, actor_image, data, dedupe_key, push_attempts, created_at)
			 VALUES (:userId, :type, :title, :appointmentId, :orderId, :actorName, :actorImage, CAST(:data AS jsonb), :dedupeKey, 0, now())
			 ON CONFLICT (user_id, dedupe_key) DO NOTHING RETURNING id`,
			{
				replacements: {
					userId: input.userId,
					type: input.type,
					title: input.title,
					appointmentId: input.appointmentId ?? null,
					orderId: input.orderId ?? null,
					actorName: input.actorName ?? null,
					actorImage: input.actorImage ?? null,
					data: input.data ? JSON.stringify(input.data) : null,
					dedupeKey: input.dedupeKey,
				},
				transaction,
			}
		);
		const created = Array.isArray(rows) && rows.length > 0;
		if (created) {
			const row = { id: rows[0].id, type: input.type, title: input.title };
			if (transaction) (transaction as any).afterCommit((): void => void announce(input.userId, row));
			else void announce(input.userId, row);
		}
		return created;
	}

	/** Never lets a notification problem undo the thing that caused it (used outside any transaction). */
	static async createQuietly(input: PatientNotificationInput): Promise<void> {
		try {
			await this.create(input);
		} catch (error) {
			console.error("[PatientNotifications] could not record a notification:", (error as Error).message);
		}
	}

	/**
	 * Called inside recordAppointmentEvent, so a notification exists exactly when the appointment event exists. The patient hears about the
	 * same events they are emailed about.
	 */
	static async fromAppointmentEvent(
		event: { id: number | string; appointmentId: number; type: string; actorType: string; data: Record<string, any> | null; notifyTo: string | null },
		transaction: Transaction
	): Promise<void> {
		if (event.notifyTo !== "patient" && event.notifyTo !== "both") return;
		const known = ["paid", "accepted", "declined", "auto_declined", "cancelled", "rescheduled", "price_changed", "payment_returned_to_wallet", "started", "completed"];
		if (!known.includes(event.type)) return;

		const [appt]: any[] = await db().query(
			`SELECT a.appointment_booked_by AS patient_id, a.schedule_date, a.booking_code,
			        trim(concat(d.first_name, ' ', d.last_name)) AS doctor_name,
			        coalesce(nullif(dp.profile_image, ''), nullif(d.profile_picture, '')) AS doctor_image
			   FROM appointments a
			   LEFT JOIN users d ON d.id = a.medic_id
			   LEFT JOIN doctor_profiles dp ON dp.user_id = a.medic_id
			  WHERE a.id = :id`,
			{ replacements: { id: event.appointmentId }, type: QueryTypes.SELECT, transaction }
		);
		if (!appt?.patient_id) return;

		const doctor = appt.doctor_name ? `Dr ${appt.doctor_name}` : "Your consultant";
		const when = friendlyWhen(appt.schedule_date);
		const data = event.data || {};
		const refund = Number(data.refundKobo) > 0 ? ` ${naira(Number(data.refundKobo))} has been returned to your wallet.` : "";
		let type: PatientNotificationType;
		let title: string;
		switch (event.type) {
			case "paid":
				type = "payment_received";
				title = `Your payment was received. ${doctor} will confirm your appointment for ${when} soon.`;
				break;
			case "accepted":
				type = "appointment_accepted";
				title = `${doctor} accepted your appointment for ${when}`;
				break;
			case "declined":
				type = "appointment_declined";
				title = `${doctor} could not take your appointment for ${when}.${refund}`;
				break;
			case "auto_declined":
				type = "appointment_declined";
				title = `${doctor} did not respond in time, so your appointment for ${when} was cancelled.${refund}`;
				break;
			case "cancelled":
				type = "appointment_cancelled";
				title = event.actorType === "doctor" ? `${doctor} cancelled your appointment for ${when}.${refund}` : `Your appointment for ${when} was cancelled.${refund}`;
				break;
			case "rescheduled": {
				type = "appointment_rescheduled";
				const to = data.to ? friendlyWhen(data.to) : when;
				title = event.actorType === "doctor" ? `${doctor} moved your appointment to ${to}` : `Your appointment was moved to ${to}`;
				break;
			}
			case "price_changed": {
				type = "price_changed";
				const before = Number(data.previousTotalKobo || 0);
				const now = Number(data.newTotalKobo || 0);
				title =
					now > before
						? `${doctor} changed their fee from ${naira(before)} to ${naira(now)}. Top up your wallet to keep your slot.`
						: `${doctor} lowered their fee from ${naira(before)} to ${naira(now)}. You pay the new amount.`;
				break;
			}
			case "payment_returned_to_wallet":
				type = "payment_returned";
				title = `The time you paid for was no longer available, so ${naira(Number(data.amountKobo || 0))} was returned to your wallet.`;
				break;
			case "started":
				type = "consultation_started";
				title = `${doctor} has started your consultation`;
				break;
			default:
				type = "consultation_completed";
				title = `Your consultation with ${doctor} has ended. Please rate it.`;
		}
		await this.create(
			{
				userId: Number(appt.patient_id),
				type,
				title,
				dedupeKey: `ev:${event.id}`,
				appointmentId: event.appointmentId,
				actorName: appt.doctor_name || null,
				actorImage: appt.doctor_image || null,
				data: event.type === "price_changed" ? { previousTotalKobo: data.previousTotalKobo, newTotalKobo: data.newTotalKobo, holdUntil: data.holdUntil || null } : null,
			},
			transaction
		);
	}

	/** One bell entry per stretch of unread messages in a conversation; later messages only change its wording and count. */
	static async upsertMessageBurst(input: { userId: number; conversationId: string; lastReadId: number; senderName: string; senderImage: string | null; preview: string; count: number }): Promise<void> {
		const title = input.count > 1 ? `${input.senderName} sent ${input.count} new messages` : `${input.senderName}: ${input.preview}`;
		const [rows]: any = await db().query(
			`INSERT INTO patient_notifications (user_id, type, title, actor_name, actor_image, data, dedupe_key, push_attempts, created_at)
			 VALUES (:userId, 'new_message', :title, :senderName, :senderImage, CAST(:data AS jsonb), :dedupeKey, 0, now())
			 ON CONFLICT (user_id, dedupe_key) DO UPDATE SET title = EXCLUDED.title, data = EXCLUDED.data
			 RETURNING id, (xmax = 0) AS inserted`,
			{ replacements: { userId: input.userId, title, senderName: input.senderName, senderImage: input.senderImage, data: JSON.stringify({ conversationId: input.conversationId, count: input.count }), dedupeKey: `msg:${input.conversationId}:${input.lastReadId}` } }
		);
		if (rows?.[0]?.inserted) void announce(input.userId, { id: rows[0].id, type: "new_message", title });
	}

	/** Wallet credits: a top-up, or money coming back from a refund or a payment that could not be used */
	static async fromWalletCredit(walletTx: { id: string; walletId: string; amount: number; kind: string | null; appointmentId?: number | null }, transaction?: Transaction): Promise<void> {
		const [wallet]: any[] = await db().query(`SELECT user_id FROM drugstore_wallets WHERE id = :id`, { replacements: { id: walletTx.walletId }, type: QueryTypes.SELECT, transaction });
		if (!wallet?.user_id) return;
		const refund = /refund/.test(String(walletTx.kind || ""));
		await this.create(
			{
				userId: Number(wallet.user_id),
				type: refund ? "refund_credit" : "wallet_credit",
				title: refund ? `${naira(walletTx.amount)} was returned to your wallet` : `${naira(walletTx.amount)} was added to your wallet`,
				dedupeKey: `wtx:${walletTx.id}`,
				appointmentId: walletTx.appointmentId ?? null,
			},
			transaction
		);
	}

	/** Drugstore order moves: payment confirmed (order placed) and delivery steps */
	static async fromOrderStatus(input: { historyId: string; orderId: string; statusType: string; toStatus: string }, transaction?: Transaction): Promise<void> {
		const [order]: any[] = await db().query(`SELECT user_id FROM drugstore_orders WHERE id = :id`, { replacements: { id: input.orderId }, type: QueryTypes.SELECT, transaction });
		if (!order?.user_id) return;
		let type: PatientNotificationType | null = null;
		let title = "";
		if (input.statusType === "payment" && input.toStatus === "paid") {
			type = "order_placed";
			title = "Your order was placed. The pharmacy will confirm it soon.";
		} else if (input.statusType === "delivery") {
			const words: Record<string, string> = {
				picked_up: "Your order has been picked up by the pharmacy.",
				in_transit: "Your order is on its way.",
				delivered: "Your order was delivered.",
				cancelled: "Your order was cancelled.",
			};
			if (words[input.toStatus]) {
				type = "order_update";
				title = words[input.toStatus];
			}
		}
		if (!type) return;
		await this.create({ userId: Number(order.user_id), type, title, dedupeKey: `ord:${input.historyId}`, orderId: input.orderId, data: { status: input.toStatus } }, transaction);
	}

	static async unreadCount(userId: number): Promise<number> {
		const [row]: any[] = await db().query(`SELECT count(*)::int AS n FROM patient_notifications WHERE user_id = :userId AND read_at IS NULL`, { replacements: { userId }, type: QueryTypes.SELECT });
		return Number(row?.n || 0);
	}

	static async list(userId: number, query: { cursor?: string; limit?: number; unreadOnly?: boolean }, now: Date = new Date()) {
		const limit = Math.min(Math.max(Number(query.limit) || 20, 1), MAX_PAGE);
		const cursor = decodeCursor(query.cursor);
		if (query.cursor && !cursor) return { status: false, code: 400, message: "That page marker is not valid" };

		const rows: any[] = await db().query(
			`SELECT id, type, title, appointment_id, order_id, actor_name, actor_image, data, read_at, created_at
			   FROM patient_notifications
			  WHERE user_id = :userId
			    ${query.unreadOnly ? "AND read_at IS NULL" : ""}
			    ${cursor ? "AND (created_at, id) < (:at, :id)" : ""}
			  ORDER BY created_at DESC, id DESC
			  LIMIT :take`,
			{ replacements: { userId, at: cursor?.at, id: cursor?.id, take: limit + 1 }, type: QueryTypes.SELECT }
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
				orderId: row.order_id,
				conversationId: row.type === "new_message" ? row.data?.conversationId || null : null,
				read: !!row.read_at,
				group: now.getTime() - createdAt.getTime() < NEW_WINDOW_MS ? "new" : "older",
				createdAt: createdAt.toISOString(),
			};
		});
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Notifications retrieved successfully",
			data: { items, nextCursor: rows.length > limit && last ? encodeCursor(new Date(last.created_at), Number(last.id)) : null, unreadCount: await this.unreadCount(userId) },
		};
	}

	static async markRead(userId: number, id: number) {
		const [rows]: any = await db().query(`UPDATE patient_notifications SET read_at = coalesce(read_at, now()) WHERE id = :id AND user_id = :userId RETURNING id`, { replacements: { id, userId } });
		if (!rows.length) return { status: false, code: 404, message: "We could not find that notification. It may have been removed." };
		return { status: true, code: 200, message: "Notification marked as read", data: { unreadCount: await this.unreadCount(userId) } };
	}

	static async markAllRead(userId: number) {
		const [, meta]: any = await db().query(`UPDATE patient_notifications SET read_at = now() WHERE user_id = :userId AND read_at IS NULL`, { replacements: { userId } });
		return { status: true, code: 200, message: "All notifications marked as read", data: { marked: Number(meta?.rowCount || 0), unreadCount: 0 } };
	}

	static async getSettings(userId: number) {
		const [row]: any[] = await db().query(`SELECT push_enabled FROM patient_notification_settings WHERE user_id = :userId`, { replacements: { userId }, type: QueryTypes.SELECT });
		return { status: true, code: 200, message: "Notification settings retrieved successfully", data: { pushNotificationsEnabled: row ? row.push_enabled !== false : true } };
	}

	static async saveSettings(userId: number, pushNotificationsEnabled: boolean) {
		await db().query(
			`INSERT INTO patient_notification_settings (user_id, push_enabled, updated_at) VALUES (:userId, :enabled, now())
			 ON CONFLICT (user_id) DO UPDATE SET push_enabled = EXCLUDED.push_enabled, updated_at = now()`,
			{ replacements: { userId, enabled: pushNotificationsEnabled } }
		);
		return { status: true, code: 200, message: "Notification settings saved", data: { pushNotificationsEnabled } };
	}
}
