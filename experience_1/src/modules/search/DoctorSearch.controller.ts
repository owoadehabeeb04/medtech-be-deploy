import { RequestHandler } from "express";
import Joi from "joi";
import { respond } from "../availability/Availability.controller";
import { DoctorSearchService } from "./DoctorSearch.service";

const SearchSchema = Joi.object({ q: Joi.string().trim().min(2).max(60).required() }).unknown(false);

/**
 * @swagger
 * /api/v1/main/doctor/search:
 *   get:
 *     summary: Home search ("Search patient, drugstore, anything...")
 *     description: >
 *       One search box, three short groups (at most 5 each). patients and appointments are only the signed-in doctor's own. A patient
 *       result carries conversationId when there is a chat thread with them, so a tap can open it. products come from the pharmacy
 *       catalogue (price as the catalogue states it, in naira); if the pharmacy service is slow or down, products is empty and unavailable is
 *       true while the other groups still answer. Needs at least 2 characters.
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, required: true, schema: { type: string, minLength: 2, maxLength: 60 } }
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
 *                     query: { type: string }
 *                     patients: { type: array, items: { type: object, properties: { name: { type: string }, image: { type: string, nullable: true }, appointments: { type: integer }, lastAppointmentAt: { type: string }, conversationId: { type: string, nullable: true } } } }
 *                     appointments: { type: array, items: { type: object, properties: { id: { type: integer }, bookingCode: { type: string, nullable: true }, patientName: { type: string }, status: { type: string }, startsAt: { type: string }, consultationType: { type: string } } } }
 *                     products:
 *                       type: object
 *                       properties:
 *                         unavailable: { type: boolean }
 *                         items: { type: array, items: { type: object, properties: { id: { type: string }, merchantId: { type: string }, name: { type: string }, brand: { type: string, nullable: true }, price: { type: number }, image: { type: string, nullable: true }, inStock: { type: boolean }, requiresPrescription: { type: boolean } } } }
 *       400: { description: Missing or too short search text, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const searchHome: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(SearchSchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, DoctorSearchService.search(req.context.user.id, query.q), "S01");
};
