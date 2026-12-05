import express from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { getHome } from "./Home.controller";

const router = express.Router();
router.get("/", Auth.verifyToken(), requireRole(AUTH_ROLE.CONSUMER), getHome);
export default router;
