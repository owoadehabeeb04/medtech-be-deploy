import { Router } from "express";
import { ownerOnly } from "../../middlewares/permission.middleware";
import GetPlansController from "./controllers/GetPlans.controller";
import GetSubscriptionController from "./controllers/GetSubscription.controller";
import SubscribeController from "./controllers/Subscribe.controller";
import ConfirmPaymentController from "./controllers/ConfirmPayment.controller";
import UpgradePlanController from "./controllers/UpgradePlan.controller";
import DowngradePlanController from "./controllers/DowngradePlan.controller";
import CancelDowngradeController from "./controllers/CancelDowngrade.controller";
import CancelSubscriptionController from "./controllers/CancelSubscription.controller";
import ToggleAutoRenewController from "./controllers/ToggleAutoRenew.controller";
import GetUpgradeQuoteController from "./controllers/GetUpgradeQuote.controller";
import RenewNowController from "./controllers/RenewNow.controller";
import GetAutoRenewBanksController from "./controllers/GetAutoRenewBanks.controller";
import SetupAutoRenewController from "./controllers/SetupAutoRenew.controller";
import GetAutoRenewController from "./controllers/GetAutoRenew.controller";
import DisconnectAutoRenewController from "./controllers/DisconnectAutoRenew.controller";
import WebhookController from "./controllers/Webhook.controller";
import { authMiddleware } from "../../middlewares/Auth.Middleware";

const subscriptionRouter: Router = Router();

// Public routes
subscriptionRouter.get("/plans", GetPlansController);
subscriptionRouter.post("/webhook", WebhookController);

// Authenticated routes
subscriptionRouter.get("/", authMiddleware, ownerOnly(), GetSubscriptionController);
subscriptionRouter.post("/subscribe", authMiddleware, ownerOnly(), SubscribeController);
subscriptionRouter.post("/confirm-payment", authMiddleware, ownerOnly(), ConfirmPaymentController);
subscriptionRouter.post("/upgrade", authMiddleware, ownerOnly(), UpgradePlanController);
subscriptionRouter.post("/downgrade", authMiddleware, ownerOnly(), DowngradePlanController);
subscriptionRouter.post("/cancel-downgrade", authMiddleware, ownerOnly(), CancelDowngradeController);
subscriptionRouter.post("/cancel", authMiddleware, ownerOnly(), CancelSubscriptionController);
subscriptionRouter.get("/quote", authMiddleware, ownerOnly(), GetUpgradeQuoteController);
subscriptionRouter.post("/renew", authMiddleware, ownerOnly(), RenewNowController);
subscriptionRouter.get("/auto-renew/banks", authMiddleware, ownerOnly(), GetAutoRenewBanksController);
subscriptionRouter.post("/auto-renew/setup", authMiddleware, ownerOnly(), SetupAutoRenewController);
subscriptionRouter.get("/auto-renew", authMiddleware, ownerOnly(), GetAutoRenewController);
subscriptionRouter.post("/auto-renew/disconnect", authMiddleware, ownerOnly(), DisconnectAutoRenewController);
subscriptionRouter.patch("/auto-renew", authMiddleware, ownerOnly(), ToggleAutoRenewController);

export default subscriptionRouter;
