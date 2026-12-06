import express, { RequestHandler } from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireDoctorOnboardingCompleted } from "../../middlewares/doctor-onboarding.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { getAllMedicAppointments } from "./controllers/GetAllMedicsAppointment.controller";
import { bookAppointment } from "./controllers/BookAppointment.controller";
import { createAppointmentReview } from "../doctor_reviews/DoctorReview.controller";
import {
	cancelMyAppointment,
	confirmAppointmentPayment,
	createAppointment,
	getMyAppointment,
	listMyAppointments,
	payAppointment,
	quoteAppointment,
	rescheduleMyAppointment,
} from "./AppointmentFlow.controller";
import {
	acceptAppointment,
	cancelDoctorAppointment,
	completeAppointment,
	declineAppointment,
	getDoctorAppointment,
	getSchedule,
	getScheduleCalendar,
	listRequests,
	listAccepted,
	rescheduleDoctorAppointment,
	startAppointment,
} from "./AppointmentDoctor.controller";

const verifyToken = Auth.verifyToken();

// Handlers hand over with next() so the response can be formatted, which would let "/mine" fall through into "/:id". A non-numeric id
// is therefore skipped ("route") here, and only real ids reach the by-id handler.
const numericId: RequestHandler = (req, _res, next) => (/^\d+$/.test(String(req.params.id)) ? next() : next("route"));
const patient = [verifyToken, requireRole(AUTH_ROLE.CONSUMER)];

// Mounted at /appointments. The order matters: fixed paths ("/mine", "/quote") before "/:id".
const router = express.Router();
router.get("/", verifyToken, requireRole(AUTH_ROLE.DOCTOR), requireDoctorOnboardingCompleted, getAllMedicAppointments);
router.post("/book", verifyToken, bookAppointment);
router.post("/quote", ...patient, quoteAppointment);
router.post("/", ...patient, createAppointment);
router.get("/mine", ...patient, listMyAppointments);
router.get("/:id", numericId, ...patient, getMyAppointment);
router.post("/:id/pay", ...patient, payAppointment);
router.post("/:id/payment/confirm", ...patient, confirmAppointmentPayment);
router.post("/:id/cancel", ...patient, cancelMyAppointment);
router.post("/:id/reschedule", ...patient, rescheduleMyAppointment);
router.post("/:appointmentId/review", verifyToken, requireRole(AUTH_ROLE.CONSUMER), createAppointmentReview);

export default router;

// Mounted at /doctor
export const doctorAppointmentsRouter = express.Router();
doctorAppointmentsRouter.use(verifyToken, requireRole(AUTH_ROLE.DOCTOR));
doctorAppointmentsRouter.get("/appointment-requests", listRequests);
doctorAppointmentsRouter.get("/accepted-appointments", listAccepted);
doctorAppointmentsRouter.get("/schedule/calendar", getScheduleCalendar);
doctorAppointmentsRouter.get("/schedule", getSchedule);
doctorAppointmentsRouter.get("/appointments/:id", getDoctorAppointment);
doctorAppointmentsRouter.post("/appointments/:id/accept", acceptAppointment);
doctorAppointmentsRouter.post("/appointments/:id/decline", declineAppointment);
doctorAppointmentsRouter.post("/appointments/:id/cancel", cancelDoctorAppointment);
doctorAppointmentsRouter.post("/appointments/:id/reschedule", rescheduleDoctorAppointment);
doctorAppointmentsRouter.post("/appointments/:id/start", startAppointment);
doctorAppointmentsRouter.post("/appointments/:id/complete", completeAppointment);
