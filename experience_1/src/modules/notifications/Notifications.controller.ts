import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { DoctorNotificationsService } from "./DoctorNotifications.service";
import { NotificationListSchema } from "./Notifications.schema";

const me = (req: any) => req.context.user.id as number;

/**
 * @swagger
 * /api/v1/main/doctor/notifications:
 *   get:
 *     summary: Doctor notifications (the bell)
 *     description: >
 *       Newest first, a page at a time (cursor). group is "new" for the last 24 hours and "older" for the rest. read is false for items the
 *       doctor has not opened (show them in bold). action is set only on a new appointment request that is still waiting for an answer; the
 *       app shows the Accept button and calls the appointment accept endpoint with appointmentId. Events: new_request, request_accepted,
 *       request_expired, patient_cancelled, patient_rescheduled, new_review, reminder_15, reminder_5, withdrawal_success, withdrawal_failed.
 *     tags: [Doctor Notifications]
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
 *                     items: { type: array, items: { $ref: '#/components/schemas/DoctorNotificationItem' } }
 *                     nextCursor: { type: string, nullable: true }
 *                     unreadCount: { type: integer }
 *       400: { description: Bad cursor or query, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listNotifications: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(NotificationListSchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, DoctorNotificationsService.list(me(req), { cursor: query.cursor, limit: query.limit, unreadOnly: query.unread === true }), "N01");
};

/**
 * @swagger
 * components:
 *   schemas:
 *     DoctorNotificationItem:
 *       type: object
 *       properties:
 *         id: { type: integer, example: 120 }
 *         type: { type: string, example: "new_request" }
 *         title: { type: string, example: "Mary Chukwu has requested an appointment on Mar 7th, 2026 10:00am" }
 *         actorName: { type: string, nullable: true, example: "Mary Chukwu" }
 *         actorImage: { type: string, nullable: true }
 *         appointmentId: { type: integer, nullable: true }
 *         read: { type: boolean }
 *         group: { type: string, enum: [new, older] }
 *         action: { type: object, nullable: true, properties: { type: { type: string, example: "accept_appointment" }, appointmentId: { type: integer } } }
 *         createdAt: { type: string, example: "2026-12-05T10:00:00.000Z", description: "The app shows '2m ago' from this" }
 */

/**
 * @swagger
 * /api/v1/main/doctor/notifications/unread-count:
 *   get:
 *     summary: Number of unread notifications (the bell badge)
 *     tags: [Doctor Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { unreadCount: { type: integer, example: 3 } } } } }
 */
export const unreadCount: RequestHandler = async (req, res, next) =>
	respond(req, res, next, DoctorNotificationsService.unreadCount(me(req)).then((unreadCount) => ({ status: true, code: 200, message: "Unread count retrieved successfully", data: { unreadCount } })), "N02");

/**
 * @swagger
 * /api/v1/main/doctor/notifications/read-all:
 *   post:
 *     summary: Mark every notification as read
 *     tags: [Doctor Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema: { type: object, properties: { data: { type: object, properties: { marked: { type: integer }, unreadCount: { type: integer, example: 0 } } } } }
 */
export const readAll: RequestHandler = async (req, res, next) => respond(req, res, next, DoctorNotificationsService.markAllRead(me(req)), "N03");

/**
 * @swagger
 * /api/v1/main/doctor/notifications/{id}/read:
 *   post:
 *     summary: Mark one notification as read
 *     description: Safe to call again. A notification that belongs to another doctor answers 404, the same as one that does not exist.
 *     tags: [Doctor Notifications]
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
export const readOne: RequestHandler = async (req, res, next) => respond(req, res, next, DoctorNotificationsService.markRead(me(req), Number(req.params.id)), "N04");
