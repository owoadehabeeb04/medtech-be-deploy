import express from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { searchHome } from "../search/DoctorSearch.controller";
import { getAppointmentsAnalytics, getConsultations, getDashboard, getEarnings, getReturningPatients } from "./DoctorHome.controller";

// Mounted at /doctor
const router = express.Router();
router.get("/dashboard", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), getDashboard);
router.get("/search", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), searchHome);
router.get("/analytics/earnings", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), getEarnings);
router.get("/analytics/consultations", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), getConsultations);
router.get("/analytics/returning-patients", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), getReturningPatients);
router.get("/analytics/appointments", Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR), getAppointmentsAnalytics);

export default router;
