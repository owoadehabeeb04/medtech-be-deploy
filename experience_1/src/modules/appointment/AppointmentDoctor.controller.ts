import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { AppointmentDoctorService } from "./AppointmentDoctor.service";
import { DoctorCancelSchema, DoctorDeclineSchema, RescheduleSchema } from "./AppointmentFlow.schema";

const id = (req: any) => Number(req.params.id);
const me = (req: any) => req.context.user.id as number;

/**
 * @swagger
 * /api/v1/main/doctor/appointment-requests:
 *   get:
 *     summary: Paid requests waiting for my answer (the "Appointment Requests" screen)
 *     description: Soonest first, cursor paging. Each item has respondBy, the time after which the request is declined automatically and the patient refunded. The swipe actions are accept and decline, below.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "{ items: [appointment], nextCursor }" }
 *       400: { description: Bad cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listRequests: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.requests(me(req), req.query as any), "D01");

/**
 * @swagger
 * /api/v1/main/doctor/accepted-appointments:
 *   get:
 *     summary: Appointments I have accepted, filtered by date (the doctor's upcoming list)
 *     description: >
 *       By default the accepted appointments that are still to happen (status confirmed, from one hour ago onward), soonest first. Filter by one
 *       Lagos calendar day with date, or a range with from and to (both inclusive). status chooses the stage: confirmed (default), in_progress
 *       (checked in or under way), completed, or all. order is asc (default) or desc. Cursor paging: pass nextCursor back until it is null.
 *       Each item has the same shape as in the appointment requests list and the day schedule. Unpaid bookings never appear.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: date, description: One Lagos calendar day (YYYY-MM-DD). Cannot be combined with from or to., schema: { type: string, example: "2026-12-07" } }
 *       - { in: query, name: from, description: First day (YYYY-MM-DD, inclusive), schema: { type: string } }
 *       - { in: query, name: to, description: Last day (YYYY-MM-DD, inclusive), schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [confirmed, in_progress, completed, all], default: confirmed } }
 *       - { in: query, name: order, schema: { type: string, enum: [asc, desc], default: asc } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "{ timezone, items: [appointment], nextCursor }" }
 *       400: { description: Bad date, status, order or cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listAccepted: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.accepted(me(req), req.query as Record<string, any>), "D20");

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}:
 *   get:
 *     summary: One appointment, for the doctor (the Appointment screen with Patient ID, name, age, sex, date, time, duration)
 *     description: >
 *       patient.patientId is a short code for the patient's account. actions says which buttons to show: canAccept, canDecline, canStart (from 15 minutes before the start until the end), canComplete, canReschedule, canCancel.
 *       Also returns: bookedBy (account holder, for a dependent or pet), bookedAt, rescheduleCount, payment (fee, service charge, total, paid, refunded), earning (what the doctor earns, status pending/available/reversed, availableAt), timeline (paid, accepted, declined, started, completed, cancelled times), conversation (conversationId, unread, last message), review (rating and comment, once left) and history (every step with who did it).
 *       Unpaid bookings are not visible to the doctor. Another doctor's appointment is 404.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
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
 *                     id: { type: integer }
 *                     bookingCode: { type: string }
 *                     status: { type: string }
 *                     patient: { type: object, properties: { patientId: { type: string, example: "ZM45XK" }, name: { type: string }, age: { type: integer }, sex: { type: string }, kind: { type: string }, profileImage: { type: string, nullable: true } } }
 *                     consultationType: { type: object, properties: { key: { type: string }, name: { type: string } } }
 *                     startsAt: { type: string }
 *                     endsAt: { type: string }
 *                     timezone: { type: string }
 *                     durationMinutes: { type: integer }
 *                     symptoms: { type: array, items: { type: string } }
 *                     additionalInfo: { type: string, nullable: true }
 *                     respondBy: { type: string, nullable: true }
 *                     actions: { type: object, properties: { canAccept: { type: boolean }, canDecline: { type: boolean }, canStart: { type: boolean }, canComplete: { type: boolean }, canReschedule: { type: boolean }, canCancel: { type: boolean } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getDoctorAppointment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.detail(me(req), id(req)), "D02");

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/accept:
 *   post:
 *     summary: Accept a request
 *     description: Moves a paid request to confirmed and tells the patient. Safe to repeat. 409 if it is no longer pending or its time has passed.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "{ appointmentId, status: confirmed }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_PENDING or TOO_LATE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const acceptAppointment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.accept(me(req), id(req)), "D03");

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/decline:
 *   post:
 *     summary: Decline a request
 *     description: Releases the time and refunds the patient in full to their wallet, then tells them. Safe to repeat. An accepted appointment is cancelled instead.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string, maxLength: 300 }
 *     responses:
 *       200: { description: "{ appointmentId, status: declined }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_PENDING, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const declineAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(DoctorDeclineSchema, req.body || {}, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentDoctorService.decline(me(req), id(req), payload.reason), "D04");
};

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/cancel:
 *   post:
 *     summary: Cancel a request or accepted appointment (reason required)
 *     description: Full refund to the patient's wallet, and the patient is told. Not possible once it has started.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, minLength: 3, maxLength: 300 }
 *     responses:
 *       200: { description: "{ appointmentId, status: cancelled }" }
 *       400: { description: Reason missing, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_CANCELLABLE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const cancelDoctorAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(DoctorCancelSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentDoctorService.cancel(me(req), id(req), payload.reason), "D05");
};

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/reschedule:
 *   post:
 *     summary: Move an appointment to another of my free times
 *     description: The new time must be inside my availability and free. The patient is told, and can cancel for a full refund if it does not suit them.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [startsAt]
 *             properties:
 *               startsAt: { type: string, example: "2026-12-08T09:00:00.000Z" }
 *     responses:
 *       200: { description: "{ appointmentId, startsAt, endsAt }" }
 *       400: { description: Bad time, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_RESCHEDULABLE or SLOT_TAKEN, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const rescheduleDoctorAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(RescheduleSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentDoctorService.reschedule(me(req), id(req), payload.startsAt), "D06");
};

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/start:
 *   post:
 *     summary: Start the consultation
 *     description: Allowed for an accepted appointment from 15 minutes before its start until its end. Safe to repeat.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "{ appointmentId, status: in_progress }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: "NOT_CONFIRMED, TOO_EARLY or TOO_LATE", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const startAppointment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.start(me(req), id(req)), "D07");

/**
 * @swagger
 * /api/v1/main/doctor/appointments/{id}/complete:
 *   post:
 *     summary: End the consultation
 *     description: Marks it completed (the patient is asked to rate it). Safe to repeat.
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "{ appointmentId, status: completed }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_STARTED, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const completeAppointment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.complete(me(req), id(req)), "D08");

/**
 * @swagger
 * /api/v1/main/doctor/schedule:
 *   get:
 *     summary: My appointments on one day (the list under the calendar)
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: date, required: true, schema: { type: string, example: "2026-12-07" }, description: Local date YYYY-MM-DD }
 *     responses:
 *       200: { description: "{ date, timezone, items: [appointment] } (paid appointments only, earliest first)" }
 *       400: { description: Bad date, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getSchedule: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.scheduleForDay(me(req), String(req.query.date || "")), "D09");

/**
 * @swagger
 * /api/v1/main/doctor/schedule/calendar:
 *   get:
 *     summary: Which days of a month have appointments (the dots on the calendar)
 *     tags: [Doctor Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: month, required: true, schema: { type: string, example: "2026-12" } }
 *     responses:
 *       200: { description: "{ month, timezone, days: [{ date, appointments, pending }] } (only days that have any)" }
 *       400: { description: Bad month, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getScheduleCalendar: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentDoctorService.scheduleCalendar(me(req), String(req.query.month || "")), "D10");
