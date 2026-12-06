import { RequestHandler } from "express";
import { AvailabilityService } from "../availability/Availability.service";
import { respond } from "../availability/Availability.controller";
import { isBookableDoctor } from "./Consultants.access";
import { ConsultantsService } from "./Consultants.service";

const notFound = { status: false, code: 404, message: "We could not find that consultant. They may no longer be taking bookings." };

const withBookableDoctor = (run: (doctorId: number) => Promise<any>) => async (id: string) => {
	const doctorId = Number(id);
	if (!(await isBookableDoctor(doctorId))) return notFound;
	return run(doctorId);
};

/**
 * @swagger
 * /api/v1/main/consultants/{id}/availability:
 *   get:
 *     summary: Free appointment times for one consultant
 *     description: >
 *       Returns, for each local date from "from" to "to" (inclusive, at most 31 days) that has at least one free slot, the free slots as UTC instants.
 *       Send startsAt back exactly as received when booking. Slots earlier than 2 hours from now, later than 60 days ahead, already booked, or held
 *       by someone who is paying are not returned. timezone is the zone the doctor's hours are in; use it only for display.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *       - { in: query, name: from, required: true, schema: { type: string, example: "2026-12-07" }, description: Local date YYYY-MM-DD }
 *       - { in: query, name: to, required: true, schema: { type: string, example: "2026-12-13" }, description: "Local date YYYY-MM-DD, not before from" }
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
 *                     timezone: { type: string, example: "Africa/Lagos" }
 *                     slotMinutes: { type: integer, example: 60 }
 *                     days:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date: { type: string, example: "2026-12-07" }
 *                           slots: { type: array, items: { type: object, properties: { startsAt: { type: string, example: "2026-12-07T07:00:00.000Z" }, endsAt: { type: string, example: "2026-12-07T08:00:00.000Z" } } } }
 *       400: { description: Invalid or too long date range, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Consultant not found or not bookable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultantAvailability: RequestHandler = async (req, res, next) =>
	respond(
		req,
		res,
		next,
		withBookableDoctor((doctorId) => AvailabilityService.freeSlots(doctorId, String(req.query.from || ""), String(req.query.to || "")))(String(req.params.id)),
		"C01"
	);

/**
 * @swagger
 * /api/v1/main/consultants/{id}/availability/calendar:
 *   get:
 *     summary: Which days of a month have free times
 *     description: One entry per calendar day of the month with the number of free slots, so days with none can be greyed out.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *       - { in: query, name: month, required: true, schema: { type: string, example: "2026-12" } }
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
 *                     timezone: { type: string }
 *                     month: { type: string, example: "2026-12" }
 *                     days: { type: array, items: { type: object, properties: { date: { type: string, example: "2026-12-07" }, freeSlots: { type: integer, example: 9 } } } }
 *       400: { description: Invalid month, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Consultant not found or not bookable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultantCalendar: RequestHandler = async (req, res, next) =>
	respond(req, res, next, withBookableDoctor((doctorId) => AvailabilityService.monthCalendar(doctorId, String(req.query.month || "")))(String(req.params.id)), "C02");


/**
 * @swagger
 * /api/v1/main/consultation-types:
 *   get:
 *     summary: Consultation categories with how many consultants each has
 *     description: The list on the "Consultants" screen and in the booking form's "Consultation type" sheet. key is what you send as consultationType when booking and as type when listing consultants. Counts are cached for a minute.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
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
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       key: { type: string, example: "dental" }
 *                       name: { type: string, example: "Dental" }
 *                       consultantCount: { type: integer, example: 22 }
 *       401: { description: Unauthorized, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultationTypes: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.categories(), "C03");

/**
 * @swagger
 * /api/v1/main/consultants:
 *   get:
 *     summary: List consultants (doctors a patient can book)
 *     description: >
 *       Only doctors who finished onboarding, are active, have a consultation rate and have weekly hours are listed. Uses a cursor, not page numbers:
 *       send nextCursor from the previous answer as cursor to get the next page (null means the end). A cursor only works with the same sort and filters it came from.
 *       total is the number of matches for the filters (cached for a minute). Sort "default" is highest rated first, then most reviewed.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: type, schema: { type: string, example: "dental" }, description: Consultation type key from GET /consultation-types }
 *       - { in: query, name: q, schema: { type: string }, description: "Search by name, 2 to 60 characters" }
 *       - { in: query, name: sort, schema: { type: string, enum: [default, rating_desc, rating_asc, price_desc, price_asc] } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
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
 *                           doctorId: { type: integer }
 *                           name: { type: string, example: "Alenbesunu Faith" }
 *                           speciality: { type: string, nullable: true, example: "General Practice" }
 *                           profileImage: { type: string, nullable: true }
 *                           rating: { type: number, example: 5 }
 *                           reviewCount: { type: integer, example: 1209 }
 *                           workingHours: { type: string, nullable: true, example: "10am - 5pm" }
 *                           rateKobo: { type: integer, example: 500000, description: Price of one consultation in kobo (divide by 100 for naira) }
 *                           isFavorite: { type: boolean }
 *                     nextCursor: { type: string, nullable: true }
 *                     total: { type: integer, example: 22 }
 *       400: { description: "Bad sort, cursor, type or q", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       401: { description: Unauthorized, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listConsultants: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.list(req.context.user.id, req.query as any), "C04");

/**
 * @swagger
 * /api/v1/main/consultants/{id}:
 *   get:
 *     summary: One consultant's profile
 *     description: Everything for the consultant page except the free times (GET /consultants/{id}/availability) and the full review list. location is the doctor's own address; facilities are not part of this yet.
 *     tags: [Consultants]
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
 *                     doctorId: { type: integer }
 *                     name: { type: string }
 *                     speciality: { type: string, nullable: true }
 *                     profileImage: { type: string, nullable: true }
 *                     rating: { type: number }
 *                     reviewCount: { type: integer }
 *                     workingHours: { type: string, nullable: true }
 *                     rateKobo: { type: integer }
 *                     isFavorite: { type: boolean }
 *                     yearsOfExperience: { type: integer, example: 11 }
 *                     patientsCount: { type: integer, example: 492 }
 *                     about: { type: string, nullable: true }
 *                     location: { type: object, properties: { addressLine1: { type: string }, addressLine2: { type: string }, city: { type: string }, state: { type: string } } }
 *                     consultationTypes: { type: array, items: { type: string } }
 *                     healthPackages: { type: array, items: { type: object, properties: { id: { type: integer }, title: { type: string }, priceKobo: { type: integer }, coverImageUrl: { type: string, nullable: true } } } }
 *       404: { description: Not found or not bookable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultant: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.detail(req.context.user.id, Number(req.params.id)), "C05");

/**
 * @swagger
 * /api/v1/main/consultants/{id}/reviews:
 *   get:
 *     summary: Reviews of a consultant
 *     description: Cursor paging like the consultant list. sort is newest (default), oldest, rating_desc or rating_asc. iFoundHelpful tells whether the caller marked it helpful.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *       - { in: query, name: sort, schema: { type: string, enum: [newest, oldest, rating_desc, rating_asc] } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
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
 *                     summary: { type: object, properties: { averageRating: { type: number }, totalReviews: { type: integer } } }
 *                     items:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id: { type: integer }
 *                           reviewerName: { type: string }
 *                           reviewerAvatarUrl: { type: string, nullable: true }
 *                           rating: { type: integer }
 *                           comment: { type: string }
 *                           createdAt: { type: string, example: "2026-12-02T13:00:00.000Z" }
 *                           helpfulCount: { type: integer }
 *                           iFoundHelpful: { type: boolean }
 *                     nextCursor: { type: string, nullable: true }
 *       400: { description: Bad sort or cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultantReviews: RequestHandler = async (req, res, next) =>
	respond(req, res, next, ConsultantsService.reviews(req.context.user.id, Number(req.params.id), req.query as any), "C06");

/**
 * @swagger
 * /api/v1/main/reviews/{reviewId}/helpful:
 *   post:
 *     summary: Mark a review helpful (the thumbs-up)
 *     description: Safe to repeat; one mark per person. Your own review cannot be marked.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: reviewId, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "Returns { reviewId, iFoundHelpful, helpfulCount }" }
 *       400: { description: Own review, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Review not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *   delete:
 *     summary: Remove your helpful mark
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: reviewId, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "Returns { reviewId, iFoundHelpful, helpfulCount }" }
 *       404: { description: Review not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const markReviewHelpful: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.setHelpful(req.context.user.id, Number(req.params.reviewId), true), "C07");
export const unmarkReviewHelpful: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.setHelpful(req.context.user.id, Number(req.params.reviewId), false), "C08");

/**
 * @swagger
 * /api/v1/main/favorites/consultants:
 *   get:
 *     summary: My favourite consultants
 *     description: Newest favourite first, cursor paging. A consultant who is no longer listed is hidden but stays saved.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "Same item shape as GET /consultants, with nextCursor" }
 *       400: { description: Bad cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listFavoriteConsultants: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.listFavorites(req.context.user.id, req.query as any), "C09");

/**
 * @swagger
 * /api/v1/main/favorites/consultants/{id}:
 *   post:
 *     summary: Add a consultant to favourites (the heart)
 *     description: Safe to repeat.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "Returns { doctorId, isFavorite: true }" }
 *       404: { description: Consultant not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *   delete:
 *     summary: Remove a consultant from favourites
 *     description: Safe to repeat.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "Returns { doctorId, isFavorite: false }" }
 */
export const addFavoriteConsultant: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.setFavorite(req.context.user.id, Number(req.params.id), true), "C10");
export const removeFavoriteConsultant: RequestHandler = async (req, res, next) => respond(req, res, next, ConsultantsService.setFavorite(req.context.user.id, Number(req.params.id), false), "C11");

/**
 * @swagger
 * /api/v1/main/availability/any:
 *   get:
 *     summary: Free times across all consultants of a type (booking with no preferred consultant)
 *     description: >
 *       For each local date from "from" to "to" (at most 7 days), the times at which at least one listed consultant of that consultation type is free, with how many are free then (consultants).
 *       Book one of them with doctorId left out (or null) and the server picks a free consultant, the one with the fewest upcoming bookings. Cached for 30 seconds, so a time can already be gone: handle 409 SLOT_TAKEN.
 *     tags: [Consultants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: type, required: true, schema: { type: string, example: "general-consultation" } }
 *       - { in: query, name: from, required: true, schema: { type: string, example: "2026-12-07" } }
 *       - { in: query, name: to, required: true, schema: { type: string, example: "2026-12-13" } }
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
 *                     timezone: { type: string }
 *                     slotMinutes: { type: integer }
 *                     consultantsConsidered: { type: integer }
 *                     days:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date: { type: string }
 *                           slots: { type: array, items: { type: object, properties: { startsAt: { type: string }, endsAt: { type: string }, consultants: { type: integer } } } }
 *       400: { description: Bad type or dates, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getAnyConsultantAvailability: RequestHandler = async (req, res, next) =>
	respond(req, res, next, AvailabilityService.freeSlotsForType(String(req.query.type || ""), String(req.query.from || ""), String(req.query.to || "")), "C12");
