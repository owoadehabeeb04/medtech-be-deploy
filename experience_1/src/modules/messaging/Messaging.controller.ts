import { RequestHandler } from "express";
import { QueryTypes } from "sequelize";
import { AUTH_ROLE } from "../../constants/constant";
import { respond } from "../availability/Availability.controller";
import { AttachmentsService } from "./Attachments.service";
import { asChatResponse } from "./ChatError";
import { Conversation } from "./Conversation.model";
import { DeviceTokenSchema, HistorySchema, ListConversationsSchema, ReadSchema, SendMessageSchema } from "./Messaging.schema";
import { MessagingService } from "./Messaging.service";

const me = (req: any) => req.context.user.id as number;
const sideOf = (req: any): "doctor" | "patient" => (req.context.user.role === AUTH_ROLE.DOCTOR ? "doctor" : "patient");
const cid = (req: any) => String(req.params.id);

/**
 * @swagger
 * components:
 *   schemas:
 *     ChatMessage:
 *       type: object
 *       properties:
 *         id: { type: integer, example: 5012, description: "Increases within a conversation; use it for ordering, paging and catching up" }
 *         conversationId: { type: string }
 *         kind: { type: string, enum: [text, image, file, audio, system] }
 *         senderId: { type: integer, nullable: true, description: "null for system lines" }
 *         mine: { type: boolean }
 *         body: { type: string, nullable: true, description: "The text. For system lines it is the sentence to show, already worded for this reader." }
 *         attachment: { type: object, nullable: true, properties: { url: { type: string }, name: { type: string }, mime: { type: string }, size: { type: integer }, durationSec: { type: integer, nullable: true } } }
 *         appointmentId: { type: integer, nullable: true }
 *         clientId: { type: string, nullable: true }
 *         read: { type: boolean, description: "On my own messages: true once the other person has read it (the ticks)" }
 *         createdAt: { type: string, example: "2026-12-05T10:00:00.000Z" }
 *     ChatConversation:
 *       type: object
 *       properties:
 *         id: { type: string }
 *         peer: { type: object, properties: { id: { type: integer }, name: { type: string, example: "Mary Chukwu" }, image: { type: string, nullable: true } } }
 *         lastMessage: { type: object, nullable: true, properties: { preview: { type: string, example: "Alright doctor" }, at: { type: string }, mine: { type: boolean } } }
 *         unread: { type: integer }
 *         pinned: { type: boolean }
 */

/**
 * @swagger
 * /api/v1/main/messages/conversations:
 *   get:
 *     summary: The Messages list (doctor and patient)
 *     description: >
 *       One row per person you have a consultation thread with. pinned is the "Pinned Messages" section (up to 10, only on the first page); items
 *       is "All Messages", newest activity first, paged with cursor. q searches the other person's name and what was said. unreadTotal is for
 *       the tab badge. Live changes arrive on the socket as conversation:updated and message:new.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     pinned: { type: array, items: { $ref: '#/components/schemas/ChatConversation' } }
 *                     items: { type: array, items: { $ref: '#/components/schemas/ChatConversation' } }
 *                     nextCursor: { type: string, nullable: true }
 *                     unreadTotal: { type: integer }
 *       400: { description: Bad cursor or query, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listConversations: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(ListConversationsSchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asChatResponse(() => MessagingService.list(me(req), sideOf(req), query)), "M01");
};

/**
 * @swagger
 * /api/v1/main/messages/unread-count:
 *   get:
 *     summary: Unread messages across all conversations (the Messages icon badge)
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { unreadTotal: { type: integer } } } } }
 */
export const unreadTotal: RequestHandler = async (req, res, next) =>
	respond(
		req,
		res,
		next,
		(async () => {
			const side = sideOf(req);
			const [row]: any[] = await Conversation.sequelize!.query(`SELECT coalesce(sum(${side}_unread), 0)::int AS n FROM conversations WHERE ${side}_id = :userId`, { replacements: { userId: me(req) }, type: QueryTypes.SELECT });
			return { status: true, code: 200, message: "Unread count retrieved successfully", data: { unreadTotal: Number(row.n) } };
		})(),
		"M02"
	);

/**
 * @swagger
 * /api/v1/main/messages/conversations/{id}/messages:
 *   get:
 *     summary: A conversation's messages
 *     description: >
 *       Without before or after: the newest page. before=<id> returns older messages (scrolling up; use nextBefore from the last answer).
 *       after=<id> returns everything newer, oldest first: call it with the newest id you have after a reconnect to catch up on anything the
 *       socket missed. Items are always returned oldest to newest. window says whether either side may type right now; outside a
 *       consultation the thread is read-only history. peerLastReadId drives the read ticks.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: before, schema: { type: integer } }
 *       - { in: query, name: after, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 30 } }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     items: { type: array, items: { $ref: '#/components/schemas/ChatMessage' } }
 *                     hasMore: { type: boolean }
 *                     nextBefore: { type: integer, nullable: true }
 *                     peerId: { type: integer }
 *                     peerLastReadId: { type: integer }
 *                     myLastReadId: { type: integer }
 *                     unread: { type: integer }
 *                     pinned: { type: boolean }
 *                     window: { type: object, properties: { open: { type: boolean }, appointmentId: { type: integer, nullable: true }, reason: { type: string, nullable: true } } }
 *       404: { description: Not found (also for someone else's conversation), content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getMessages: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(HistorySchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asChatResponse(() => MessagingService.history(me(req), cid(req), query)), "M03");
};

/**
 * @swagger
 * /api/v1/main/messages/conversations/{id}/messages:
 *   post:
 *     summary: Send a message (REST twin of the socket event message:send)
 *     description: >
 *       clientId is made by the app for each message (a UUID is fine). Sending the same clientId again returns the first message with
 *       duplicate true and does nothing else, so a retry after a bad connection is always safe. For text send body. For image, file or
 *       audio first upload the file (see attachments) and send its attachmentId, with an optional caption in body. Only possible during a
 *       consultation: otherwise 403 with code CHAT_CLOSED.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clientId]
 *             properties:
 *               clientId: { type: string, example: "5b0b1e6e-7d2e-4a5e-9b43-1d3f1f1e2a10" }
 *               kind: { type: string, enum: [text, image, file, audio], default: text }
 *               body: { type: string, maxLength: 4000 }
 *               attachmentId: { type: string }
 *     responses:
 *       201: { description: Sent, content: { application/json: { schema: { type: object, properties: { data: { type: object, properties: { message: { $ref: '#/components/schemas/ChatMessage' }, duplicate: { type: boolean } } } } } } } }
 *       200: { description: Already sent (same clientId) }
 *       400: { description: "Empty or too long message, bad clientId or attachment" }
 *       403: { description: "CHAT_CLOSED (outside a consultation) or RECIPIENT_UNAVAILABLE" }
 *       404: { description: Conversation or attachment not found }
 *       409: { description: Attachment already sent }
 */
export const sendMessage: RequestHandler = async (req, res, next) => {
	const body = req.context.validateSchema(SendMessageSchema, req.body, next);
	if (!body) return;
	return respond(req, res, next, asChatResponse(() => MessagingService.send(me(req), cid(req), body)), "M04");
};

/**
 * @swagger
 * /api/v1/main/messages/conversations/{id}/read:
 *   post:
 *     summary: Mark a conversation as read
 *     description: >
 *       Marks everything up to upToId (default the latest message) as read, clears the unread count and the matching bell entry, and shows
 *       the ticks to the other person. Safe to repeat; it never goes backwards.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { upToId: { type: integer } } }
 *     responses:
 *       200: { description: Success, content: { application/json: { schema: { type: object, properties: { data: { type: object, properties: { unread: { type: integer }, lastReadId: { type: integer } } } } } } } }
 *       404: { description: Not found }
 */
export const markRead: RequestHandler = async (req, res, next) => {
	const body = req.context.validateSchema(ReadSchema, req.body || {}, next);
	if (!body) return;
	return respond(req, res, next, asChatResponse(() => MessagingService.markRead(me(req), cid(req), body.upToId)), "M05");
};

/**
 * @swagger
 * /api/v1/main/messages/conversations/{id}/pin:
 *   put:
 *     summary: Pin a conversation to the top of the Messages list
 *     description: At most 10 pinned conversations (409 PIN_LIMIT after that). Pins are private to each person.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Pinned }
 *       404: { description: Not found }
 *       409: { description: Too many pinned }
 *   delete:
 *     summary: Unpin a conversation
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Unpinned }
 *       404: { description: Not found }
 */
export const pin: RequestHandler = async (req, res, next) => respond(req, res, next, asChatResponse(() => MessagingService.setPinned(me(req), cid(req), true)), "M06");
export const unpin: RequestHandler = async (req, res, next) => respond(req, res, next, asChatResponse(() => MessagingService.setPinned(me(req), cid(req), false)), "M07");

/**
 * @swagger
 * /api/v1/main/messages/conversations/{id}/attachments:
 *   post:
 *     summary: Upload a photo, document or voice note for a chat
 *     description: >
 *       Multipart form with the file in "file" (and durationSec for a voice note, at most 300). The server looks inside the file: photos
 *       (jpeg, png, webp, heic), documents (pdf, doc, docx) and voice notes (m4a, mp3, aac, ogg, wav) up to 10 MB are accepted, anything else is 415.
 *       The answer contains attachmentId: send that in a message (kind image, file or audio). An upload that is never sent is discarded after a day.
 *       Only possible during a consultation.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema: { type: object, properties: { file: { type: string, format: binary }, durationSec: { type: integer } } }
 *     responses:
 *       201: { description: Uploaded, content: { application/json: { schema: { type: object, properties: { data: { type: object, properties: { attachmentId: { type: string }, kind: { type: string }, url: { type: string }, name: { type: string }, mime: { type: string }, size: { type: integer }, durationSec: { type: integer, nullable: true } } } } } } } }
 *       400: { description: "No file, or voice note too long" }
 *       403: { description: CHAT_CLOSED }
 *       413: { description: File too large }
 *       415: { description: Unsupported file type }
 */
export const uploadAttachment: RequestHandler = async (req, res, next) =>
	respond(req, res, next, asChatResponse(() => AttachmentsService.upload(me(req), cid(req), (req as any).file, req.body?.durationSec === undefined ? undefined : Number(req.body.durationSec))), "M08");

/**
 * @swagger
 * /api/v1/main/messages/devices:
 *   post:
 *     summary: Register this phone for chat pushes (patients)
 *     description: Doctors register their phone with the doctor settings endpoint; patients use this one. Call it on login and whenever Firebase gives the app a new token. Safe to repeat.
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deviceId, deviceToken, platform]
 *             properties:
 *               deviceId: { type: string }
 *               deviceToken: { type: string }
 *               platform: { type: string, enum: [ios, android] }
 *     responses:
 *       200: { description: Registered }
 *       400: { description: Invalid body }
 *       403: { description: Doctors use the doctor settings endpoint }
 */
export const registerDevice: RequestHandler = async (req, res, next) => {
	const body = req.context.validateSchema(DeviceTokenSchema, req.body, next);
	if (!body) return;
	return respond(
		req,
		res,
		next,
		(async () => {
			await Conversation.sequelize!.query(
				`INSERT INTO user_device_tokens (user_id, device_id, device_token, platform, is_active, last_seen_at, created_at, updated_at)
				 VALUES (:userId, :deviceId, :deviceToken, :platform, true, now(), now(), now())
				 ON CONFLICT (user_id, device_id) DO UPDATE SET device_token = EXCLUDED.device_token, platform = EXCLUDED.platform, is_active = true, last_seen_at = now(), updated_at = now()`,
				{ replacements: { userId: me(req), ...body } }
			);
			// A token belongs to one phone: if another person was logged in on it before, they stop getting this phone's pushes
			await Conversation.sequelize!.query(`UPDATE user_device_tokens SET is_active = false WHERE device_token = :deviceToken AND user_id <> :userId`, { replacements: { userId: me(req), deviceToken: body.deviceToken } });
			return { status: true, code: 200, message: "Device registered", data: { deviceId: body.deviceId } };
		})(),
		"M09"
	);
};

/**
 * @swagger
 * /api/v1/main/messages/devices/{deviceId}:
 *   delete:
 *     summary: Stop chat pushes to this phone (call on logout)
 *     tags: [Messaging]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: deviceId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 */
export const removeDevice: RequestHandler = async (req, res, next) =>
	respond(
		req,
		res,
		next,
		(async () => {
			await Conversation.sequelize!.query(`UPDATE user_device_tokens SET is_active = false WHERE user_id = :userId AND device_id = :deviceId`, { replacements: { userId: me(req), deviceId: String(req.params.deviceId) } });
			return { status: true, code: 200, message: "Device removed", data: null as unknown };
		})(),
		"M10"
	);
