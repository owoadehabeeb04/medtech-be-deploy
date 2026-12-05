import { RequestHandler } from "express";
import { DateTime } from "luxon";
import { respond } from "../availability/Availability.controller";
import { DEFAULT_TIMEZONE } from "../appointment/appointment-time";
import { YearQuerySchema } from "./DoctorHome.schema";
import { DoctorHomeService } from "./DoctorHome.service";

const me = (req: any) => req.context.user.id as number;
const yearOf = (query: any) => Number(query.year) || DateTime.now().setZone(DEFAULT_TIMEZONE).year;

/**
 * @swagger
 * /api/v1/main/doctor/dashboard:
 *   get:
 *     summary: Doctor Home dashboard
 *     description: >
 *       Everything the Home screen shows in one call. Cards are all-time totals; each has a trend comparing the last 7 days with the 7 days
 *       before (percent is null when the earlier week had nothing to compare with). nextAppointment is the soonest confirmed or in-progress
 *       consultation that has not finished, or null. appointmentRequests are paid requests waiting for the doctor's answer. patients counts
 *       different people the doctor has a live appointment with. remoteMonitoring is not built yet and always says available false.
 *       Money is in kobo (integers).
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string, example: "Dashboard retrieved successfully" }
 *                 data:
 *                   type: object
 *                   properties:
 *                     doctor: { type: object, properties: { firstName: { type: string, example: "Tamara" }, lastName: { type: string }, image: { type: string, nullable: true } } }
 *                     unreadNotifications: { type: integer, example: 3 }
 *                     nextAppointment:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         id: { type: integer, example: 41 }
 *                         status: { type: string, enum: [confirmed, in_progress] }
 *                         startsAt: { type: string, example: "2026-12-08T07:00:00.000Z" }
 *                         patientName: { type: string, example: "Abdul Sanni" }
 *                         patientImage: { type: string, nullable: true }
 *                         consultationType: { type: string, example: "Consultation" }
 *                     appointmentRequests: { type: integer, example: 4 }
 *                     patients: { type: integer, example: 9 }
 *                     practiceSummary:
 *                       type: object
 *                       properties:
 *                         totalEarned: { type: object, properties: { amountKobo: { type: integer, example: 33500000 }, trend: { $ref: '#/components/schemas/Trend' } } }
 *                         totalConsultations: { type: object, properties: { count: { type: integer, example: 92 }, trend: { $ref: '#/components/schemas/Trend' } } }
 *                     remoteMonitoring: { type: object, properties: { available: { type: boolean, example: false }, patients: { type: array, items: { type: object } }, alert: { nullable: true, type: object } } }
 */
export const getDashboard: RequestHandler = async (req, res, next) => respond(req, res, next, DoctorHomeService.dashboard(me(req)), "H01");

/**
 * @swagger
 * components:
 *   schemas:
 *     Trend:
 *       type: object
 *       properties:
 *         percent: { type: integer, nullable: true, example: 10, description: "Always positive; use direction for the arrow. Null when there was nothing to compare with." }
 *         direction: { type: string, enum: [up, down, flat] }
 */
const analytics =
	(suffix: string, run: (doctorId: number, year: number) => Promise<any>): RequestHandler =>
	async (req, res, next) => {
		const query = req.context.validateSchema(YearQuerySchema, req.query, next);
		if (!query) return;
		return respond(req, res, next, run(me(req), yearOf(query)), suffix);
	};

/**
 * @swagger
 * /api/v1/main/doctor/analytics/earnings:
 *   get:
 *     summary: Analytics, Total amount earned
 *     description: Earnings per month for one calendar year (Lagos time), all 12 months always present. cumulativeKobo is the running total including openingKobo (everything earned before that year). totalKobo is all-time. Reversed earnings are excluded. Money is in kobo.
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: year, schema: { type: integer, example: 2026 }, description: "2020 up to next year. Defaults to the current year." }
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
 *                     year: { type: integer }
 *                     totalKobo: { type: integer }
 *                     openingKobo: { type: integer }
 *                     trend: { $ref: '#/components/schemas/Trend' }
 *                     months: { type: array, items: { type: object, properties: { month: { type: integer, example: 3 }, amountKobo: { type: integer }, cumulativeKobo: { type: integer } } } }
 *       400: { description: Invalid year, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getEarnings = analytics("H02", (id, year) => DoctorHomeService.earnings(id, year));

/**
 * @swagger
 * /api/v1/main/doctor/analytics/consultations:
 *   get:
 *     summary: Analytics, Total consultations
 *     description: Completed consultations per month for one calendar year (Lagos time); total is all-time.
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: year, schema: { type: integer, example: 2026 } }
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
 *                     year: { type: integer }
 *                     total: { type: integer, example: 92 }
 *                     trend: { $ref: '#/components/schemas/Trend' }
 *                     months: { type: array, items: { type: object, properties: { month: { type: integer }, count: { type: integer } } } }
 *       400: { description: Invalid year, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getConsultations = analytics("H03", (id, year) => DoctorHomeService.consultations(id, year));

/**
 * @swagger
 * /api/v1/main/doctor/analytics/returning-patients:
 *   get:
 *     summary: Analytics, Returning patients
 *     description: A returning patient is someone with a second or later completed consultation with this doctor. Months split into regular and remoteMonitoring (remote monitoring is not built yet, so it is always 0). total is how many different people have come back, all-time.
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: year, schema: { type: integer, example: 2026 } }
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
 *                     year: { type: integer }
 *                     total: { type: integer, example: 15 }
 *                     trend: { $ref: '#/components/schemas/Trend' }
 *                     months: { type: array, items: { type: object, properties: { month: { type: integer }, regular: { type: integer }, remoteMonitoring: { type: integer }, total: { type: integer } } } }
 *       400: { description: Invalid year, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getReturningPatients = analytics("H04", (id, year) => DoctorHomeService.returningPatients(id, year));

/**
 * @swagger
 * /api/v1/main/doctor/analytics/appointments:
 *   get:
 *     summary: Analytics, Appointments this week
 *     description: Appointments (paid and not cancelled, declined or expired) for the current Monday to Sunday in Lagos time, by day, all 7 days always present. monthTotal is the current calendar month. trend compares this week with last week.
 *     tags: [Doctor Home]
 *     security: [{ bearerAuth: [] }]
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
 *                     weekStart: { type: string, example: "2026-12-07" }
 *                     weekTotal: { type: integer, example: 13 }
 *                     monthTotal: { type: integer, example: 13 }
 *                     trend: { $ref: '#/components/schemas/Trend' }
 *                     days: { type: array, items: { type: object, properties: { day: { type: integer, example: 1 }, label: { type: string, example: "Mon" }, date: { type: string }, count: { type: integer } } } }
 */
export const getAppointmentsAnalytics: RequestHandler = async (req, res, next) => respond(req, res, next, DoctorHomeService.appointments(me(req)), "H05");
