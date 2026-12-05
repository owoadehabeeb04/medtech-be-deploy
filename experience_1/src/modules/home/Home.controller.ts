import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { HomeService } from "./Home.service";

/**
 * @swagger
 * /api/v1/main/home:
 *   get:
 *     summary: Everything the patient home screen shows, in one call
 *     description: >
 *       greetingName ("Hello, Mia"), upcomingAppointments (the next 3, same shape as GET /appointments/mine), categories (the 6 with the most consultants, with a few avatars),
 *       topConsultants (10 best rated, with the caller's hearts), healthPackages (10 newest) and facilities (always an empty list for now).
 *       Everything except the greeting, the appointments and the hearts is the same for all patients and is kept for a minute, so this is cheap to call whenever the screen opens.
 *     tags: [Home]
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
 *                   type: object
 *                   properties:
 *                     greetingName: { type: string, nullable: true, example: "Mia" }
 *                     upcomingAppointments: { type: array, items: { type: object } }
 *                     categories: { type: array, items: { type: object, properties: { key: { type: string }, name: { type: string }, consultantCount: { type: integer }, avatars: { type: array, items: { type: string } } } } }
 *                     topConsultants: { type: array, items: { type: object } }
 *                     healthPackages: { type: array, items: { type: object } }
 *                     facilities: { type: array, items: { type: object } }
 *       401: { description: Unauthorized, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getHome: RequestHandler = async (req, res, next) => respond(req, res, next, HomeService.get(req.context.user.id), "HM1");
