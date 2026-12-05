import express, { RequestHandler } from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { createWithdrawal, getBanks, getFinances, getTransactions, getWithdrawal, listWithdrawals, quoteWithdrawal } from "./Finances.controller";

// Handlers hand over with next(), which would let "/withdrawals/quote" fall into "/withdrawals/:id". Only a UUID reaches the by-id handler.
const uuidId: RequestHandler = (req, _res, next) => (/^[0-9a-f-]{36}$/i.test(String(req.params.id)) ? next() : next("route"));

// Mounted at /doctor/finances
const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR));
router.get("/", getFinances);
router.get("/transactions", getTransactions);
router.get("/banks", getBanks);
router.post("/withdrawals/quote", quoteWithdrawal);
router.post("/withdrawals", createWithdrawal);
router.get("/withdrawals", listWithdrawals);
router.get("/withdrawals/:id", uuidId, getWithdrawal);

export default router;
