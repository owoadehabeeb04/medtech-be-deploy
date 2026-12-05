import express from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { deleteOverride, getAvailability, putOverride, replaceWeekly } from "./Availability.controller";

const router = express.Router();
const verifyToken = Auth.verifyToken();

router.use(verifyToken, requireRole(AUTH_ROLE.DOCTOR));
router.get("/availability", getAvailability);
router.put("/availability/weekly", replaceWeekly);
router.put("/availability/dates/:date", putOverride);
router.delete("/availability/dates/:date", deleteOverride);

export default router;
