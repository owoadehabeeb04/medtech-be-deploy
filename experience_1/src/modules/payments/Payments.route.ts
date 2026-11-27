import { Router } from "express";
import { pagaWebhook } from "./PagaWebhook.controller";
import { paymentReturnPage } from "./PaymentReturn.controller";

// Public routes: Paga's callback is authenticated by its hash, and the return page decides nothing.
const router: Router = Router();

router.post("/paga/webhook", pagaWebhook);
router.get("/return", paymentReturnPage);

export default router;
