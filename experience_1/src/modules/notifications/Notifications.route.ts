import express, { RequestHandler } from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { listNotifications, readAll, readOne, unreadCount } from "./Notifications.controller";

// Only a plain number reaches the by-id handler
const numericId: RequestHandler = (req, _res, next) => (/^\d{1,18}$/.test(String(req.params.id)) ? next() : next("route"));

// Mounted at /doctor/notifications
const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR));
router.get("/", listNotifications);
router.get("/unread-count", unreadCount);
router.post("/read-all", readAll);
router.post("/:id/read", numericId, readOne);

export default router;
