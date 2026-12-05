import express from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { getTopUpOptions, getWallet, getWalletTransactions } from "./Wallet.controller";

// Mounted at /wallet. Patients and doctors both have a spending wallet.
const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.CONSUMER, AUTH_ROLE.DOCTOR));
router.get("/", getWallet);
router.get("/transactions", getWalletTransactions);
router.get("/topup/options", getTopUpOptions);

export default router;
