import { QueryTypes, Transaction } from "sequelize";
import { applicationConfig } from "../../config";
import { escapeLike } from "../finances/Finances.service";
import { ChatError } from "./ChatError";
import { Conversation } from "./Conversation.model";
import { MessageAlerts } from "./MessageAlerts";
import { MessageKind } from "./Message.model";
import { publishToUser } from "./Realtime";

const db = () => Conversation.sequelize!;
export const MAX_BODY = 4000;
export const MAX_PINNED = 10;
const GRACE_MINUTES = () => Number(process.env.CHAT_GRACE_MINUTES ?? 30);
const MAX_PAGE = 50;

type Side = "doctor" | "patient";
const other = (side: Side): Side => (side === "doctor" ? "patient" : "doctor");

const encode = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
const decode = (cursor?: string): { at: Date; id: string } | null => {
	if (!cursor) return null;
	try {
		const [iso, id] = Buffer.from(cursor, "base64url").toString().split("|");
		const at = new Date(iso);
		return Number.isNaN(at.getTime()) || !/^[0-9a-f-]{36}$/i.test(id || "") ? null : { at, id };
	} catch {
		return null;
	}
};

const previewOf = (kind: MessageKind, body: string | null, meta: Record<string, any> | null): string => {
	if (kind === "image") return "Photo";
	if (kind === "audio") return "Voice message";
	if (kind === "file") return `File: ${meta?.name || "attachment"}`;
	return (body || "").replace(/\s+/g, " ").trim().slice(0, 120);
};

export interface SendInput {
	clientId: string;
	kind?: "text" | "image" | "file" | "audio";
	body?: string;
	attachmentId?: string;
}

/** Turns a stored system line into the sentence this viewer should see. */
const systemText = (meta: Record<string, any> | null, side: Side): string => {
	const who = side === "doctor" ? meta?.patientName || "your patient" : meta?.doctorName ? `Dr ${meta.doctorName}` : "your consultant";
	return meta?.event === "consultation_ended" ? `Your consultation with ${who} has ended.` : `This is the beginning of your consultation with ${who}`;
};

const shapeMessage = (row: any, userId: number, side: Side, peerLastReadId: number) => ({
	id: Number(row.id),
	conversationId: row.conversation_id,
	kind: row.kind as MessageKind,
	senderId: row.sender_id === null ? null : Number(row.sender_id),
	mine: row.sender_id !== null && Number(row.sender_id) === userId,
	body: row.kind === "system" ? systemText(row.meta, side) : row.body,
	attachment: ["image", "file", "audio"].includes(row.kind) ? row.meta || null : null,
	appointmentId: row.appointment_id,
	clientId: row.client_id,
	// Ticks: my message is "read" once the other person's read marker has passed it
	read: row.sender_id !== null && Number(row.sender_id) === userId && Number(row.id) <= peerLastReadId,
	createdAt: new Date(row.created_at).toISOString(),
});

export class MessagingService {
	// ------------------------------------------------------------------------------------------------------ who may talk, and when
	static async loadForUser(conversationId: string, userId: number, transaction?: Transaction, lock = false) {
		if (!/^[0-9a-f-]{36}$/i.test(conversationId)) throw new ChatError(404, "Conversation not found", "NOT_FOUND");
		const [row]: any[] = await db().query(`SELECT * FROM conversations WHERE id = :conversationId ${lock ? "FOR UPDATE" : ""}`, { replacements: { conversationId }, type: QueryTypes.SELECT, transaction });
		// Someone else's conversation looks exactly like one that does not exist
		if (!row || (Number(row.doctor_id) !== userId && Number(row.patient_id) !== userId)) throw new ChatError(404, "Conversation not found", "NOT_FOUND");
		const side: Side = Number(row.doctor_id) === userId ? "doctor" : "patient";
		return { row, side };
	}

	/** Chat is open from shortly before a confirmed consultation until a little after it should have ended, and while one is in progress. */
	static async windowFor(doctorId: number, patientId: number, now: Date = new Date(), transaction?: Transaction): Promise<{ open: boolean; appointmentId: number | null; reason: string | null }> {
		const early = applicationConfig.appointments?.startEarlyMinutes ?? 15;
		const [row]: any[] = await db().query(
			`SELECT id FROM appointments
			  WHERE medic_id = :doctorId AND appointment_booked_by = :patientId
			    AND (status = 'in_progress'
			      OR (status = 'confirmed'
			          AND CAST(:now AS timestamptz) >= schedule_date - make_interval(mins => :early)
			          AND CAST(:now AS timestamptz) <= coalesce(ends_at, schedule_date + interval '1 hour') + make_interval(mins => :grace)))
			  ORDER BY schedule_date LIMIT 1`,
			{ replacements: { doctorId, patientId, now, early, grace: GRACE_MINUTES() }, type: QueryTypes.SELECT, transaction }
		);
		return row ? { open: true, appointmentId: Number(row.id), reason: null } : { open: false, appointmentId: null, reason: "You can message each other during a consultation. This conversation is read-only until the next one." };
	}

	static async ensureConversation(doctorId: number, patientId: number, transaction?: Transaction): Promise<string> {
		await db().query(`INSERT INTO conversations (id, doctor_id, patient_id, doctor_unread, patient_unread, doctor_last_read_id, patient_last_read_id, pinned_by_doctor, pinned_by_patient, created_at, updated_at)
		                  VALUES (gen_random_uuid(), :doctorId, :patientId, 0, 0, 0, 0, false, false, now(), now()) ON CONFLICT (doctor_id, patient_id) DO NOTHING`, { replacements: { doctorId, patientId }, transaction });
		const [row]: any[] = await db().query(`SELECT id FROM conversations WHERE doctor_id = :doctorId AND patient_id = :patientId`, { replacements: { doctorId, patientId }, type: QueryTypes.SELECT, transaction });
		return row.id;
	}

	/**
	 * Called inside recordAppointmentEvent. A paid booking opens the thread; the doctor starting and completing the consultation add the
	 * "beginning" and "ended" lines. Each is stored once per event, and tells the phones only after the transaction has committed.
	 */
	static async onAppointmentEvent(event: { id: number | string; appointmentId: number; type: string }, transaction: Transaction): Promise<void> {
		if (!["paid", "started", "completed"].includes(event.type)) return;
		const [appt]: any[] = await db().query(
			`SELECT a.medic_id, a.appointment_booked_by, a.patient_name, trim(coalesce(d.first_name,'') || ' ' || coalesce(d.last_name,'')) AS doctor_name
			   FROM appointments a LEFT JOIN users d ON d.id = a.medic_id WHERE a.id = :id`,
			{ replacements: { id: event.appointmentId }, type: QueryTypes.SELECT, transaction }
		);
		if (!appt?.medic_id || !appt.appointment_booked_by || Number(appt.medic_id) === Number(appt.appointment_booked_by)) return;
		const conversationId = await this.ensureConversation(Number(appt.medic_id), Number(appt.appointment_booked_by), transaction);
		if (event.type === "paid") return;

		const meta = { event: event.type === "started" ? "consultation_started" : "consultation_ended", appointmentId: event.appointmentId, patientName: appt.patient_name, doctorName: appt.doctor_name };
		const [rows]: any = await db().query(
			`INSERT INTO messages (conversation_id, sender_id, kind, body, meta, appointment_id, client_id, created_at)
			 VALUES (:conversationId, NULL, 'system', NULL, CAST(:meta AS jsonb), :appointmentId, :clientId, now()) ON CONFLICT DO NOTHING RETURNING id, created_at`,
			{ replacements: { conversationId, meta: JSON.stringify(meta), appointmentId: event.appointmentId, clientId: `sys:${event.id}` }, transaction }
		);
		if (!rows.length) return;
		const message = { id: Number(rows[0].id), conversationId, kind: "system", senderId: null as number | null, body: null as string | null, createdAt: new Date(rows[0].created_at).toISOString() };
		transaction.afterCommit(() => {
			for (const [userId, side] of [[Number(appt.medic_id), "doctor"], [Number(appt.appointment_booked_by), "patient"]] as Array<[number, Side]>) {
				publishToUser(userId, "message:new", { ...message, mine: false, text: systemText(meta, side), body: systemText(meta, side), attachment: null, appointmentId: event.appointmentId, read: false });
			}
		});
	}

	// ------------------------------------------------------------------------------------------------------ sending
	static async send(userId: number, conversationId: string, input: SendInput) {
		const clientId = String(input.clientId || "").trim();
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) throw new ChatError(400, "A client id of 8 to 64 letters, numbers, - or _ is required so a retry is never sent twice", "BAD_CLIENT_ID");
		const kind = input.kind || (input.attachmentId ? "file" : "text");
		if (kind === "text") {
			const body = String(input.body ?? "");
			if (!body.trim()) throw new ChatError(400, "A message cannot be empty", "EMPTY_MESSAGE");
			if (body.length > MAX_BODY) throw new ChatError(400, `A message can have at most ${MAX_BODY} characters`, "MESSAGE_TOO_LONG");
		} else if (!input.attachmentId) {
			throw new ChatError(400, "Upload the file first and send its attachmentId", "ATTACHMENT_REQUIRED");
		}

		const result = await db().transaction(async (t) => {
			const { row: conv, side } = await this.loadForUser(conversationId, userId, t, true);
			const recipientId = Number(side === "doctor" ? conv.patient_id : conv.doctor_id);

			// The same send arriving again returns the first one and does nothing else
			const [existing]: any[] = await db().query(`SELECT * FROM messages WHERE conversation_id = :conversationId AND sender_id = :userId AND client_id = :clientId`, { replacements: { conversationId, userId, clientId }, type: QueryTypes.SELECT, transaction: t });
			if (existing) return { duplicate: true as const, row: existing, conv, side, recipientId, senderName: "", recipientSide: other(side), unreadAfter: 0, lastReadBefore: 0 };

			const [recipient]: any[] = await db().query(`SELECT is_active FROM users WHERE id = :recipientId`, { replacements: { recipientId }, type: QueryTypes.SELECT, transaction: t });
			if (!recipient || recipient.is_active === false) throw new ChatError(403, "This person can no longer receive messages", "RECIPIENT_UNAVAILABLE");
			const window = await this.windowFor(Number(conv.doctor_id), Number(conv.patient_id), new Date(), t);
			if (!window.open) throw new ChatError(403, window.reason || "This conversation is closed", "CHAT_CLOSED");

			let meta: Record<string, any> | null = null;
			let body: string | null = kind === "text" ? String(input.body).trim() : null;
			if (kind !== "text") {
				const [att]: any[] = await db().query(`SELECT * FROM message_attachments WHERE id = :id FOR UPDATE`, { replacements: { id: String(input.attachmentId) }, type: QueryTypes.SELECT, transaction: t }).catch((): any[] => []);
				if (!att || att.conversation_id !== conversationId || Number(att.uploader_id) !== userId) throw new ChatError(404, "Attachment not found", "ATTACHMENT_NOT_FOUND");
				if (att.used_at) throw new ChatError(409, "This attachment was already sent", "ATTACHMENT_USED");
				if (att.kind !== kind) throw new ChatError(400, `That attachment is a ${att.kind}, not a ${kind}`, "ATTACHMENT_KIND");
				meta = { url: att.url, name: att.file_name, mime: att.mime, size: Number(att.size), durationSec: att.duration_sec };
				body = input.body ? String(input.body).trim().slice(0, 1000) || null : null;
				await db().query(`UPDATE message_attachments SET used_at = now() WHERE id = :id`, { replacements: { id: att.id }, transaction: t });
			}

			const [inserted]: any = await db().query(
				`INSERT INTO messages (conversation_id, sender_id, kind, body, meta, appointment_id, client_id, created_at)
				 VALUES (:conversationId, :userId, :kind, :body, CAST(:meta AS jsonb), :appointmentId, :clientId, now()) RETURNING *`,
				{ replacements: { conversationId, userId, kind, body, meta: meta ? JSON.stringify(meta) : null, appointmentId: window.appointmentId, clientId }, transaction: t }
			);
			const row = inserted[0];
			const me = side, them = other(side);
			// Sending counts as having read everything so far; the other side gains one unread
			await db().query(
				`UPDATE conversations SET last_message_id = :id, last_message_at = :at, last_message_preview = :preview, last_message_sender_id = :userId,
				        ${me}_last_read_id = greatest(${me}_last_read_id, :id), ${me}_unread = 0, ${them}_unread = ${them}_unread + 1, updated_at = now()
				  WHERE id = :conversationId`,
				{ replacements: { id: row.id, at: row.created_at, preview: previewOf(kind, body, meta), userId, conversationId }, transaction: t }
			);
			const [sender]: any[] = await db().query(`SELECT trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) AS name FROM users WHERE id = :userId`, { replacements: { userId }, type: QueryTypes.SELECT, transaction: t });
			return { duplicate: false as const, row, conv, side, recipientId, senderName: sender?.name || "Someone", recipientSide: them, unreadAfter: Number(conv[`${them}_unread`]) + 1, lastReadBefore: Number(conv[`${them}_last_read_id`]) };
		});

		const peerRead = Number(result.conv[`${other(result.side)}_last_read_id`]);
		const forMe = shapeMessage(result.row, userId, result.side, peerRead);
		if (!result.duplicate) {
			publishToUser(userId, "message:new", forMe);
			publishToUser(result.recipientId, "message:new", shapeMessage(result.row, result.recipientId, result.recipientSide, 0));
			const preview = previewOf(result.row.kind, result.row.body, result.row.meta);
			publishToUser(result.recipientId, "conversation:updated", { conversationId, unread: result.unreadAfter, lastMessagePreview: preview, lastMessageAt: forMe.createdAt });
			publishToUser(userId, "conversation:updated", { conversationId, unread: 0, lastMessagePreview: preview, lastMessageAt: forMe.createdAt });
			// Not in the app? Then a push and a bell entry, once per unread stretch. Never allowed to fail the send.
			void MessageAlerts.afterSend({ conversationId, recipientId: result.recipientId, recipientSide: result.recipientSide, senderName: result.senderName, preview, unreadAfter: result.unreadAfter, recipientLastReadId: result.lastReadBefore, senderId: userId }).catch((error) => console.error("[Messaging] alert failed:", (error as Error).message));
		}
		return { status: true, code: result.duplicate ? 200 : 201, message: result.duplicate ? "Message already sent" : "Message sent", data: { message: forMe, duplicate: result.duplicate } };
	}

	// ------------------------------------------------------------------------------------------------------ reading
	static async markRead(userId: number, conversationId: string, upToId?: number) {
		const { peerId, readerUnread, marked } = await db().transaction(async (t) => {
			const { row, side } = await this.loadForUser(conversationId, userId, t, true);
			const me = side, peer = Number(side === "doctor" ? row.patient_id : row.doctor_id);
			const last = row.last_message_id === null ? 0 : Number(row.last_message_id);
			const target = Math.min(upToId === undefined ? last : Math.max(Number(upToId) || 0, 0), last);
			if (target <= Number(row[`${me}_last_read_id`])) return { peerId: peer, readerUnread: Number(row[`${me}_unread`]), marked: 0 };
			// Recount instead of subtracting, so the number is right however sends and reads interleaved
			const [count]: any[] = await db().query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = :conversationId AND sender_id IS NOT NULL AND sender_id <> :userId AND id > :target`, { replacements: { conversationId, userId, target }, type: QueryTypes.SELECT, transaction: t });
			await db().query(`UPDATE conversations SET ${me}_last_read_id = :target, ${me}_unread = :n, updated_at = now() WHERE id = :conversationId`, { replacements: { target, n: count.n, conversationId }, transaction: t });
			if (side === "doctor") await db().query(`UPDATE doctor_notifications SET read_at = now() WHERE doctor_id = :userId AND type = 'new_message' AND read_at IS NULL AND data->>'conversationId' = :conversationId`, { replacements: { userId, conversationId }, transaction: t });
			return { peerId: peer, readerUnread: count.n, marked: target };
		});
		if (marked > 0) {
			publishToUser(peerId, "read", { conversationId, readerId: userId, upToId: marked });
			// Every device of the reader (a second phone, a tablet) clears its badge too
			publishToUser(userId, "conversation:updated", { conversationId, unread: readerUnread });
		}
		return { status: true, code: 200, message: "Marked as read", data: { conversationId, unread: readerUnread, lastReadId: marked || undefined } };
	}

	static async history(userId: number, conversationId: string, query: { before?: number; after?: number; limit?: number }) {
		const { row, side } = await this.loadForUser(conversationId, userId);
		const limit = Math.min(Math.max(Number(query.limit) || 30, 1), MAX_PAGE);
		const peerRead = Number(row[`${other(side)}_last_read_id`]);
		const catchUp = query.after !== undefined;
		const rows: any[] = await db().query(
			catchUp
				? `SELECT * FROM messages WHERE conversation_id = :conversationId AND id > :after ORDER BY id ASC LIMIT :take`
				: `SELECT * FROM messages WHERE conversation_id = :conversationId ${query.before !== undefined ? "AND id < :before" : ""} ORDER BY id DESC LIMIT :take`,
			{ replacements: { conversationId, after: query.after, before: query.before, take: limit + 1 }, type: QueryTypes.SELECT }
		);
		const hasMore = rows.length > limit;
		const page = rows.slice(0, limit);
		// page is newest-first when scrolling back; remember its oldest id before it is put in reading order
		const oldestInPage = page.length ? Number(page[page.length - 1].id) : null;
		const ordered = catchUp ? page : [...page].reverse();
		const peerId = Number(side === "doctor" ? row.patient_id : row.doctor_id);
		const window = await this.windowFor(Number(row.doctor_id), Number(row.patient_id));
		return {
			status: true,
			code: 200,
			message: "Messages retrieved successfully",
			data: {
				conversationId,
				items: ordered.map((m) => shapeMessage(m, userId, side, peerRead)),
				// Older messages are fetched with before=<oldest id>; after a reconnect, after=<newest id> returns what was missed
				hasMore,
				nextBefore: !catchUp && hasMore ? oldestInPage : null,
				peerId,
				peerLastReadId: peerRead,
				myLastReadId: Number(row[`${side}_last_read_id`]),
				unread: Number(row[`${side}_unread`]),
				pinned: !!row[`pinned_by_${side}`],
				window,
			},
		};
	}

	// ------------------------------------------------------------------------------------------------------ the Messages list
	static async list(userId: number, side: Side, query: { q?: string; cursor?: string; limit?: number }) {
		const limit = Math.min(Math.max(Number(query.limit) || 20, 1), MAX_PAGE);
		const cursor = decode(query.cursor);
		if (query.cursor && !cursor) throw new ChatError(400, "That page marker is not valid", "BAD_CURSOR");
		const them = other(side);
		const q = String(query.q || "").trim();
		const search = q.length >= 1 ? `AND ((coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) ILIKE :like OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.kind <> 'system' AND m.body ILIKE :like))` : "";
		const select = `SELECT c.id, c.${them}_id AS peer_id, c.last_message_preview, c.last_message_at, c.last_message_sender_id, c.${side}_unread AS unread, c.pinned_by_${side} AS pinned,
		                       c.created_at, coalesce(c.last_message_at, c.created_at) AS sort_at, u.first_name, u.last_name,
		                       coalesce(nullif(up.profile_image, ''), nullif(dp.profile_image, ''), nullif(u.profile_picture, '')) AS image
		                  FROM conversations c
		                  JOIN users u ON u.id = c.${them}_id
		                  LEFT JOIN user_profiles up ON up.user_id = u.id
		                  LEFT JOIN doctor_profiles dp ON dp.user_id = u.id
		                 WHERE c.${side}_id = :userId`;
		const replacements: Record<string, unknown> = { userId, like: `%${escapeLike(q)}%`, take: limit + 1, at: cursor?.at, id: cursor?.id };
		const shape = (r: any) => ({
			id: r.id,
			peer: { id: Number(r.peer_id), name: `${r.first_name || ""} ${r.last_name || ""}`.trim() || "Unknown", image: r.image || null },
			lastMessage: r.last_message_at ? { preview: r.last_message_preview, at: new Date(r.last_message_at).toISOString(), mine: Number(r.last_message_sender_id) === userId } : null,
			unread: Number(r.unread),
			pinned: !!r.pinned,
		});
		const pinned = cursor ? [] : ((await db().query(`${select} AND c.pinned_by_${side} ${search} ORDER BY sort_at DESC, c.id DESC LIMIT ${MAX_PINNED}`, { replacements, type: QueryTypes.SELECT })) as any[]);
		const rows: any[] = await db().query(`${select} AND NOT c.pinned_by_${side} ${search} ${cursor ? "AND (coalesce(c.last_message_at, c.created_at), c.id) < (CAST(:at AS timestamptz), CAST(:id AS uuid))" : ""} ORDER BY sort_at DESC, c.id DESC LIMIT :take`, { replacements, type: QueryTypes.SELECT });
		const page = rows.slice(0, limit);
		const last = page[page.length - 1];
		const [totals]: any[] = await db().query(`SELECT coalesce(sum(${side}_unread), 0)::int AS n FROM conversations WHERE ${side}_id = :userId`, { replacements: { userId }, type: QueryTypes.SELECT });
		return {
			status: true,
			code: 200,
			message: "Conversations retrieved successfully",
			data: { pinned: pinned.map(shape), items: page.map(shape), nextCursor: rows.length > limit && last ? encode(new Date(last.sort_at), last.id) : null, unreadTotal: Number(totals.n) },
		};
	}

	static async setPinned(userId: number, conversationId: string, pinned: boolean) {
		return db().transaction(async (t) => {
			const { side } = await this.loadForUser(conversationId, userId, t, true);
			if (pinned) {
				const [count]: any[] = await db().query(`SELECT count(*)::int AS n FROM conversations WHERE ${side}_id = :userId AND pinned_by_${side} AND id <> :conversationId`, { replacements: { userId, conversationId }, type: QueryTypes.SELECT, transaction: t });
				if (count.n >= MAX_PINNED) throw new ChatError(409, `You can pin at most ${MAX_PINNED} conversations`, "PIN_LIMIT");
			}
			await db().query(`UPDATE conversations SET pinned_by_${side} = :pinned WHERE id = :conversationId`, { replacements: { pinned, conversationId }, transaction: t });
			return { status: true, code: 200, message: pinned ? "Conversation pinned" : "Conversation unpinned", data: { conversationId, pinned } };
		});
	}

	/** Who is on the other end, for the chat header. */
	static async peerOf(userId: number, conversationId: string) {
		const { row, side } = await this.loadForUser(conversationId, userId);
		return Number(side === "doctor" ? row.patient_id : row.doctor_id);
	}
}
