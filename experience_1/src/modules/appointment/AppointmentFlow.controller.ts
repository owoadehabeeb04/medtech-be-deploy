import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { IdempotencyService } from "../payments/Idempotency.service";
import { AppointmentBookingService } from "./AppointmentBooking.service";
import { AppointmentPaymentService } from "./AppointmentPayment.service";
import { CancelSchema, CreateBookingSchema, PaySchema, QuoteSchema, RescheduleSchema } from "./AppointmentFlow.schema";

const id = (req: any) => Number(req.params.id);

/**
 * @swagger
 * /api/v1/main/appointments/quote:
 *   post:
 *     summary: Price and check a time before booking (the "Review Summary" screen)
 *     description: Prices are computed on the server (the rate plus a service charge, 7.5% by default); the app never sends an amount. slotValid says whether the time can still be booked right now.
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [doctorId, startsAt]
 *             properties:
 *               doctorId: { type: integer }
 *               startsAt: { type: string, example: "2026-12-07T07:00:00.000Z", description: Exactly as returned by the consultant availability endpoint }
 *     responses:
 *       200:
 *         description: Quote
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     subtotalKobo: { type: integer, example: 500000 }
 *                     serviceChargeKobo: { type: integer, example: 37500 }
 *                     totalKobo: { type: integer, example: 537500 }
 *                     startsAt: { type: string }
 *                     endsAt: { type: string }
 *                     durationMinutes: { type: integer, example: 60 }
 *                     timezone: { type: string, example: "Africa/Lagos" }
 *                     slotValid: { type: boolean }
 *                     slotProblem: { type: string, nullable: true }
 *                     consultant: { type: object, properties: { doctorId: { type: integer }, name: { type: string }, speciality: { type: string }, profileImage: { type: string }, rating: { type: number }, reviewCount: { type: integer } } }
 *       400: { description: Bad input, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Consultant not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const quoteAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(QuoteSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentBookingService.quote(req.context.user.id, payload), "B01");
};

/**
 * @swagger
 * /api/v1/main/appointments:
 *   post:
 *     summary: Book an appointment (holds the time for 15 minutes)
 *     description: >
 *       Creates the booking as awaiting_payment and holds the time for holdExpiresAt (15 minutes). Then call POST /appointments/{id}/pay.
 *       The time is guaranteed by the database: two people can never hold the same consultant at the same time (409 SLOT_TAKEN).
 *       doctorId null (or missing) means "no preference": a consultant of that consultation type who is free at that time is chosen (the one with the fewest upcoming bookings).
 *       Send an Idempotency-Key header so a double tap or a retry returns the first booking instead of making a second.
 *       Errors you should handle: 400 UNKNOWN_CONSULTATION_TYPE / TYPE_NOT_OFFERED, 404 consultant not found, 409 SLOT_TAKEN / ALREADY_BOOKED, 429 TOO_MANY_HOLDS (3 unpaid bookings at once).
 *     parameters:
 *       - { in: header, name: Idempotency-Key, required: false, schema: { type: string }, description: Unique value per booking attempt }
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [consultationType, patientKind, patientName, gender, age, startsAt]
 *             properties:
 *               doctorId: { type: integer, nullable: true }
 *               consultationType: { type: string, example: "general-consultation", description: key from GET /consultation-types }
 *               patientKind: { type: string, enum: [self, dependent, pet] }
 *               patientName: { type: string, example: "Mia Bello" }
 *               gender: { type: string, enum: [male, female] }
 *               age: { type: integer, minimum: 0, maximum: 120, example: 28 }
 *               startsAt: { type: string, example: "2026-12-07T07:00:00.000Z" }
 *               symptoms: { type: array, maxItems: 8, items: { type: string, example: "Fever" } }
 *               additionalInfo: { type: string, description: At most 120 words }
 *     responses:
 *       201: { description: "Booked and held. Returns the appointment (see GET /appointments/{id}) with status awaiting_payment" }
 *       400: { description: Validation failed or unknown consultation type, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Consultant not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: SLOT_TAKEN or ALREADY_BOOKED, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       429: { description: TOO_MANY_HOLDS, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const createAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(CreateBookingSchema, req.body, next);
	if (!payload) return;
	const userId = req.context.user.id;
	return respond(
		req,
		res,
		next,
		IdempotencyService.runApi(`exp:${userId}:appointment-book`, req.get("Idempotency-Key"), req.body, () => AppointmentBookingService.book(userId, { ...payload, doctorId: payload.doctorId ?? null })),
		"B02"
	);
};

/**
 * @swagger
 * /api/v1/main/appointments/{id}/pay:
 *   post:
 *     summary: Pay for a held booking
 *     description: >
 *       method "wallet" pays at once from the wallet (402 INSUFFICIENT_BALANCE with balanceKobo and requiredKobo if it is not enough) and the booking becomes pending (waiting for the consultant to accept; the consultant is emailed).
 *       method "card" or "bank_transfer" returns authorizationUrl: open it in the in-app browser, then call POST /appointments/{id}/payment/confirm when the patient comes back.
 *       The booking is also confirmed by Paga's own notification and a background check, so a closed app does not lose it. If the held time is taken before the payment arrives, the money is returned to the wallet.
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [method]
 *             properties:
 *               method: { type: string, enum: [wallet, card, bank_transfer] }
 *     responses:
 *       200: { description: "wallet: { appointmentId, bookingCode, status, paidKobo, method, walletBalanceKobo }. card/bank_transfer: { appointmentId, reference, authorizationUrl, amountKobo, provider, method, expiresAt }" }
 *       400: { description: "Bad method, or no email on the account for card/transfer", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       402: { description: INSUFFICIENT_BALANCE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found (or not yours), content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: "ALREADY_PAID, NOT_PAYABLE or SLOT_TAKEN", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: Payments temporarily unavailable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const payAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(PaySchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentBookingService.pay(req.context.user.id, id(req), payload.method), "B03");
};

/**
 * @swagger
 * /api/v1/main/appointments/{id}/payment/confirm:
 *   post:
 *     summary: Check a card or transfer payment after the patient comes back
 *     description: Asks Paga; nothing is trusted from the app. paid false means not confirmed yet (try again shortly). returnedToWallet true means the time was taken meanwhile and the money is in the wallet.
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "{ paid, status, returnedToWallet? }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: Payments temporarily unavailable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const confirmAppointmentPayment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentPaymentService.confirm(req.context.user.id, id(req)), "B04");

/**
 * @swagger
 * /api/v1/main/appointments/mine:
 *   get:
 *     summary: My appointments (the "My Appointments" screen)
 *     description: >
 *       tab=upcoming (default; soonest first: paid and accepted appointments, and unpaid ones still held), tab=completed (newest first), tab=cancelled (cancelled, declined, expired and no-show).
 *       Cursor paging (nextCursor, null at the end). Group by monthKey for the month headings. Each item has actions that say which buttons to show (Reschedule, Cancel, Review, Re-Book), so the app never repeats the rules.
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [upcoming, completed, cancelled] } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "{ items: [appointment], nextCursor }" }
 *       400: { description: Bad tab or cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listMyAppointments: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentBookingService.listMine(req.context.user.id, req.query as any), "B05");

/**
 * @swagger
 * /api/v1/main/appointments/{id}:
 *   get:
 *     summary: One of my appointments (the "Appointment Details" screen)
 *     description: >
 *       status is one of awaiting_payment, pending (paid, waiting for the consultant), confirmed, in_progress, completed, cancelled, declined, expired, no_show.
 *       Money is in kobo. startsAt and endsAt are UTC instants; timezone is the zone to show them in. actions: { canPay, canCancel, canReschedule, canReview, canRebook, reason }.
 *       Someone else's appointment is 404.
 *     tags: [Appointments]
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
 *                     bookingCode: { type: string, example: "RTU4T5" }
 *                     status: { type: string }
 *                     consultant: { type: object, properties: { doctorId: { type: integer }, name: { type: string }, speciality: { type: string }, profileImage: { type: string } } }
 *                     consultationType: { type: object, properties: { key: { type: string }, name: { type: string } } }
 *                     patient: { type: object, properties: { kind: { type: string }, name: { type: string }, gender: { type: string }, age: { type: integer } } }
 *                     startsAt: { type: string }
 *                     endsAt: { type: string }
 *                     monthKey: { type: string, example: "2026-12" }
 *                     timezone: { type: string }
 *                     durationMinutes: { type: integer }
 *                     amounts: { type: object, properties: { rateKobo: { type: integer }, serviceChargeKobo: { type: integer }, totalKobo: { type: integer }, paidKobo: { type: integer }, refundedKobo: { type: integer } } }
 *                     symptoms: { type: array, items: { type: string } }
 *                     additionalInfo: { type: string, nullable: true }
 *                     holdExpiresAt: { type: string, nullable: true }
 *                     actions: { type: object, properties: { canPay: { type: boolean }, canCancel: { type: boolean }, canReschedule: { type: boolean }, canReview: { type: boolean }, canRebook: { type: boolean }, reason: { type: string } } }
 *       404: { description: Not found (or not yours), content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getMyAppointment: RequestHandler = async (req, res, next) => respond(req, res, next, AppointmentBookingService.detail(req.context.user.id, id(req)), "B06");

/**
 * @swagger
 * /api/v1/main/appointments/{id}/cancel:
 *   post:
 *     summary: Cancel my appointment
 *     description: >
 *       Refunds go to the wallet. Not yet accepted by the consultant: full refund. Accepted: 24 hours or more ahead, full refund; 2 to 24 hours ahead, the consultation fee only (the service charge is kept); under 2 hours, none.
 *       An unpaid booking is simply released. Safe to repeat. The answer says what was refunded (refundKobo) and why (basis, note).
 *     tags: [Appointments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reasonCode]
 *             properties:
 *               reasonCode: { type: string, enum: [scheduling_conflict, feeling_better, prefer_different_doctor, personal_reasons, other] }
 *               note: { type: string, maxLength: 300 }
 *     responses:
 *       200: { description: "{ appointmentId, status, refundKobo, basis, note }" }
 *       400: { description: Bad reason, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: NOT_CANCELLABLE (already started or finished), content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const cancelMyAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(CancelSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentBookingService.cancel(req.context.user.id, id(req), payload), "B07");
};

/**
 * @swagger
 * /api/v1/main/appointments/{id}/reschedule:
 *   post:
 *     summary: Move my appointment to another free time
 *     description: >
 *       Allowed for paid appointments (waiting or accepted) up to 12 hours before the start, twice per appointment (actions.canReschedule tells you, with reason when not). The price and the consultant's acceptance stay.
 *       The new time must be one returned by GET /consultants/{id}/availability. 409 SLOT_TAKEN if someone else got it first.
 *     tags: [Appointments]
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
 *       200: { description: "{ appointmentId, startsAt, endsAt, rescheduleCount }" }
 *       400: { description: "Bad time, or the same time as now", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: "NOT_RESCHEDULABLE, SLOT_TAKEN or ALREADY_BOOKED", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const rescheduleMyAppointment: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(RescheduleSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, AppointmentBookingService.reschedule(req.context.user.id, id(req), payload), "B08");
};
