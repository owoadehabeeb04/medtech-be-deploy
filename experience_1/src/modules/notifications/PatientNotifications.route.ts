import express, { RequestHandler } from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { getPatientNotificationSettings, listPatientNotifications, patientReadAll, patientReadOne, patientUnreadCount, savePatientNotificationSettings } from "./PatientNotifications.controller";

// Only a plain number reaches the by-id handler
const numericId: RequestHandler = (req, _res, next) => (/^\d{1,18}$/.test(String(req.params.id)) ? next() : next("route"));

// Mounted at /notifications
const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.CONSUMER));
router.get("/", listPatientNotifications);
router.get("/unread-count", patientUnreadCount);
router.get("/settings", getPatientNotificationSettings);
router.put("/settings", savePatientNotificationSettings);
router.post("/read-all", patientReadAll);
router.post("/:id/read", numericId, patientReadOne);

export default router;
