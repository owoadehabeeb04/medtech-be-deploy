import { INTERNAL_SERVER_ERROR } from "http-status";
import { NextFunction, Request, RequestHandler, Response } from "express";
import { ERR_USER } from "../../constants/error-codes";
import { AvailabilityService } from "./Availability.service";
import { PutOverrideSchema, ReplaceWeeklySchema } from "./Availability.schema";

export const respond = async (req: Request, res: Response, next: NextFunction, serviceCall: Promise<any>, errorSuffix: string) => {
	const { manageApplicationErrors, manageAsyncOps, errorCode, encrypt } = req.context;
	const [error, data] = await manageAsyncOps(serviceCall);

	if (error) {
		console.error(`[Availability ${errorSuffix}]`, error);
		return next(manageApplicationErrors({ message: error.message, statusCode: INTERNAL_SERVER_ERROR, errorCode: errorCode(ERR_USER, errorSuffix) }));
	}
	if (!data.status) {
		return next(manageApplicationErrors({ message: data.message, statusCode: data.code || INTERNAL_SERVER_ERROR, errorCode: errorCode(ERR_USER, data.data?.code || errorSuffix), errors: data.data }));
	}
	res.response = { message: data.message, statusCode: data.code, data: encrypt(data.data) };
	return next();
};

/**
 * @swagger
 * /api/v1/main/doctor/availability:
 *   get:
 *     summary: The doctor's weekly hours and day-specific changes
 *     description: >
 *       weekly always lists all 7 weekdays (0 = Sunday ... 6 = Saturday), each with its time ranges in the doctor's local time.
 *       overrides lists days from today onward that differ from the weekly hours (closed, or a specific list of slots).
 *       timezone is the zone these clock times are in; slotMinutes is the length of one bookable slot.
 *     tags: [Doctor Availability]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string, example: "Availability retrieved successfully" }
 *                 data:
 *                   type: object
 *                   properties:
 *                     timezone: { type: string, example: "Africa/Lagos" }
 *                     slotMinutes: { type: integer, example: 60 }
 *                     weekly:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           weekday: { type: integer, example: 1 }
 *                           ranges: { type: array, items: { type: object, properties: { start: { type: string, example: "08:00" }, end: { type: string, example: "17:00" } } } }
 *                     overrides:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date: { type: string, example: "2026-12-07" }
 *                           closed: { type: boolean }
 *                           slots: { type: array, items: { type: string, example: "09:00" } }
 *       401: { description: Unauthorized, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       403: { description: Forbidden — caller is not a doctor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getAvailability: RequestHandler = async (req, res, next) => respond(req, res, next, AvailabilityService.getForDoctor(req.context.user.id), "A01");

/**
 * @swagger
 * /api/v1/main/doctor/availability/weekly:
 *   put:
 *     summary: Replace the weekly hours
 *     description: >
 *       Sends the whole week at once; whatever is not sent is treated as "not available". Times are "HH:mm" on the 24 hour clock
 *       (use "24:00" as an end to run to midnight), must fall on a slot boundary (60 minutes), and ranges on one weekday must not overlap.
 *       Rejected with 409 SLOT_HAS_BOOKING if it would remove a time that already has a paid booking (the response lists them).
 *     tags: [Doctor Availability]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [days]
 *             properties:
 *               days:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [weekday, ranges]
 *                   properties:
 *                     weekday: { type: integer, minimum: 0, maximum: 6, example: 1 }
 *                     ranges: { type: array, items: { type: object, properties: { start: { type: string, example: "08:00" }, end: { type: string, example: "17:00" } } } }
 *     responses:
 *       200: { description: Saved; returns the same shape as GET /doctor/availability }
 *       400: { description: Invalid times or overlapping ranges, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       401: { description: Unauthorized, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       403: { description: Forbidden, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: SLOT_HAS_BOOKING, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const replaceWeekly: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(ReplaceWeeklySchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AvailabilityService.replaceWeekly(req.context.user.id, payload.days), "A02");
};

/**
 * @swagger
 * /api/v1/main/doctor/availability/dates/{date}:
 *   put:
 *     summary: Change one day (the "Appointment Timings" screen)
 *     description: >
 *       Overrides the weekly hours for one local calendar day. Send closed: true to take the day off, or slots (start times like
 *       "09:00") to REPLACE that day's hours with exactly those slots. Past days cannot be changed. Rejected with 409
 *       SLOT_HAS_BOOKING if a paid booking would no longer be offered.
 *     tags: [Doctor Availability]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: date, required: true, schema: { type: string, example: "2026-12-07" }, description: Local date YYYY-MM-DD }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               closed: { type: boolean }
 *               slots: { type: array, items: { type: string, example: "09:00" } }
 *     responses:
 *       200: { description: Saved }
 *       400: { description: Invalid date or times, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: SLOT_HAS_BOOKING, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *   delete:
 *     summary: Put one day back to the weekly hours
 *     tags: [Doctor Availability]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: date, required: true, schema: { type: string, example: "2026-12-07" } }
 *     responses:
 *       200: { description: Reset }
 *       400: { description: Invalid date, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: SLOT_HAS_BOOKING, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const putOverride: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(PutOverrideSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AvailabilityService.putOverride(req.context.user.id, String(req.params.date), payload), "A03");
};

export const deleteOverride: RequestHandler = async (req, res, next) => respond(req, res, next, AvailabilityService.deleteOverride(req.context.user.id, String(req.params.date)), "A04");
