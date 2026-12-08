import { RequestHandler } from "express";
import Joi from "joi";
import { respond } from "../availability/Availability.controller";
import { NotificationListSchema } from "./Notifications.schema";
import { PatientNotificationsService } from "./PatientNotifications.service";

const me = (req: any) => req.context.user.id as number;

/**
 * @swagger
 * /api/v1/main/notifications:
 *   get:
 *     summary: Patient notifications (the bell)
 *     description: >
 *       Newest first, a page at a time (cursor). group is "new" for the last 24 hours and "older" for the rest. read is false for items the
 *       patient has not opened (show them in bold). Open appointmentId, orderId or conversationId when set. Types: payment_received,
 *       appointment_accepted, appointment_declined, appointment_cancelled, appointment_rescheduled, price_changed, payment_returned,
 *       consultation_started, consultation_completed, reminder_15, reminder_5, new_message, wallet_credit, refund_credit, order_placed,
 *       order_update. A live notification:new event (id, type, title, unreadCount) arrives on the socket when a new one is added.
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *       - { in: query, name: unread, schema: { type: boolean }, description: "Only unread items" }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     items:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id: { type: integer }
 *                           type: { type: string, example: "appointment_accepted" }
 *                           title: { type: string, example: "Dr Ada Okafor accepted your appointment for Mar 7th, 2026 10:00am" }
 *                           actorName: { type: string, nullable: true }
 *                           actorImage: { type: string, nullable: true }
 *                           appointmentId: { type: integer, nullable: true }
 *                           orderId: { type: string, nullable: true }
 *                           conversationId: { type: string, nullable: true }
 *                           read: { type: boolean }
 *                           group: { type: string, enum: [new, older] }
 *                           createdAt: { type: string }
 *                     nextCursor: { type: string, nullable: true }
 *                     unreadCount: { type: integer }
 *       400: { description: Bad cursor or query, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listPatientNotifications: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(NotificationListSchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, PatientNotificationsService.list(me(req), { cursor: query.cursor, limit: query.limit, unreadOnly: query.unread === true }), "PN01");
};

/**
 * @swagger
 * /api/v1/main/notifications/unread-count:
 *   get:
 *     summary: Number on the patient bell
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { unreadCount: { type: integer, example: 3 } } } } }
 */
export const patientUnreadCount: RequestHandler = async (req, res, next) =>
	respond(req, res, next, PatientNotificationsService.unreadCount(me(req)).then((unreadCount) => ({ status: true, code: 200, message: "Unread count retrieved successfully", data: { unreadCount } })), "PN02");

/**
 * @swagger
 * /api/v1/main/notifications/read-all:
 *   post:
 *     summary: Mark every patient notification as read
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { marked: { type: integer }, unreadCount: { type: integer, example: 0 } } } } }
 */
export const patientReadAll: RequestHandler = async (req, res, next) => respond(req, res, next, PatientNotificationsService.markAllRead(me(req)), "PN03");

/**
 * @swagger
 * /api/v1/main/notifications/{id}/read:
 *   post:
 *     summary: Mark one patient notification as read
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { unreadCount: { type: integer } } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const patientReadOne: RequestHandler = async (req, res, next) => respond(req, res, next, PatientNotificationsService.markRead(me(req), Number(req.params.id)), "PN04");

/**
 * @swagger
 * /api/v1/main/notifications/settings:
 *   get:
 *     summary: Patient notification settings
 *     description: pushNotificationsEnabled is true unless the patient turned push off. The bell list is filled either way.
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { pushNotificationsEnabled: { type: boolean } } } } }
 *   put:
 *     summary: Turn patient push notifications on or off
 *     tags: [Patient Notifications]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [pushNotificationsEnabled], properties: { pushNotificationsEnabled: { type: boolean } } }
 *     responses:
 *       200: { description: Saved }
 *       400: { description: Invalid body, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getPatientNotificationSettings: RequestHandler = async (req, res, next) => respond(req, res, next, PatientNotificationsService.getSettings(me(req)), "PN05");

const SettingsSchema = Joi.object({ pushNotificationsEnabled: Joi.boolean().required() }).unknown(false);
export const savePatientNotificationSettings: RequestHandler = async (req, res, next) => {
	const body = req.context.validateSchema(SettingsSchema, req.body, next);
	if (!body) return;
	return respond(req, res, next, PatientNotificationsService.saveSettings(me(req), body.pushNotificationsEnabled), "PN06");
};
