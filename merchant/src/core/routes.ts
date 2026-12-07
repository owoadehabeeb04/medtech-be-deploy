import express, { Application } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "../config/swagger";
import { applicationConfig } from "../config";

import healthRouter from "../modules/health/Health.route";
import merchantAuthRouter from "../modules/merchant_auth/MerchantAuth.route";
import uploadRouter from "../modules/upload/Upload.route";
import onboardingRouter from "../modules/merchant_onboarding/MerchantOnboarding.route";
import settingsRouter from "../modules/merchant_settings/MerchantSettings.route";
import productRouter from "../modules/products/Product.route";
import discountRouter from "../modules/discounts/Discount.route";
import categoryRouter from "../modules/categories/Category.route";
import supportRouter from "../modules/support/Support.route";
import subscriptionRouter from "../modules/subscriptions/Subscription.route";
import reviewRouter from "../modules/pharmacy_reviews/PharmacyReview.route";
import teamRouter from "../modules/team/Team.route";
import meRouter from "../modules/team/Me.route";
import walletRouter from "../modules/wallet/Wallet.route";
import PagaWebhookController from "../modules/payments/PagaWebhook.controller";
import PagaCollectWebhookController from "../modules/payments/PagaCollectWebhook.controller";
import PagaPayoutWebhookController from "../modules/payments/PagaPayoutWebhook.controller";
import { authMiddleware } from "../middlewares/Auth.Middleware";
import { ownerOnly } from "../middlewares/permission.middleware";
import drugstoreInternalRouter from "../modules/drugstore_internal/DrugstoreInternal.route";
import reconciliationRouter from "../modules/reconciliation/Reconciliation.route";
import jobsRouter from "../modules/jobs/Jobs.route";
import seedRouter from "../modules/seed/Seed.route";
import { internalAuthMiddleware } from "../middlewares/internal-auth.middleware";
import { internalRateLimiter } from "../middlewares/rate-limit.middleware";
import drugstoreAnalyticsRouter from "../modules/drugstore_orders/DrugstoreAnalytics.route";
import drugstoreDashboardRouter from "../modules/drugstore_orders/DrugstoreDashboard.route";
import drugstoreOrderRouter from "../modules/drugstore_orders/DrugstoreOrder.route";
import drugstorePrescriptionRouter from "../modules/drugstore_prescriptions/DrugstorePrescription.route";
import inStoreSaleRouter from "../modules/in_store_sales/InStoreSale.route";

export default function (app: Application) {
	app.use(cors());
	app.use(
		express.json({
			
			verify: (req, _res, buf) => {
				(req as express.Request).rawBody = Buffer.from(buf);
			},
		})
	);
	app.use(express.urlencoded({ extended: true }));
	app.use(helmet() as any);
	app.use(cookieParser() as any);

	app.get("/api-docs.json", (req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.send(swaggerSpec);
	});

	const swaggerOptions = {
		explorer: true,
		swaggerOptions: {
			persistAuthorization: true,
		},
	};

	app.use("/api-docs", swaggerUi.serve as any, swaggerUi.setup(swaggerSpec, swaggerOptions));

	const apiRouter = express.Router();

	apiRouter.use("/health", healthRouter);
	apiRouter.use("/auth", merchantAuthRouter);

	apiRouter.use("/upload", uploadRouter);
	apiRouter.use("/onboarding", authMiddleware, ownerOnly(), onboardingRouter);
	apiRouter.use("/settings", settingsRouter);
	apiRouter.use("/products", authMiddleware, productRouter);
	apiRouter.use("/discounts", authMiddleware, discountRouter);
	apiRouter.use("/categories", authMiddleware, categoryRouter);
	apiRouter.use("/support", authMiddleware, supportRouter);
	apiRouter.use("/subscriptions", subscriptionRouter);
	// Public: Paga calls this after a Checkout payment (authenticated by its hash, not a login)
	apiRouter.post("/payments/paga/webhook", PagaWebhookController);
	apiRouter.post("/payments/paga/payout-webhook", PagaPayoutWebhookController);
	apiRouter.post("/payments/paga/collect-webhook", PagaCollectWebhookController);
	apiRouter.use("/wallet", authMiddleware, walletRouter);
	apiRouter.use("/reviews", authMiddleware, reviewRouter);
	apiRouter.use("/team", authMiddleware, teamRouter);
	apiRouter.use("/me", authMiddleware, meRouter);
	apiRouter.use("/dashboard", authMiddleware, drugstoreDashboardRouter);
	apiRouter.use("/analytics", authMiddleware, drugstoreAnalyticsRouter);
	apiRouter.use("/drugstore-orders", authMiddleware, drugstoreOrderRouter);
	apiRouter.use("/in-store-sales", authMiddleware, inStoreSaleRouter);
	apiRouter.use("/drugstore-prescriptions", authMiddleware, drugstorePrescriptionRouter);
	apiRouter.use("/internal/drugstore", internalAuthMiddleware, internalRateLimiter, drugstoreInternalRouter);
	// Admin read-only reports, protected by the internal signature until the admin login exists
	apiRouter.use("/internal/reconciliation", internalAuthMiddleware, internalRateLimiter, reconciliationRouter);
	apiRouter.use("/internal/jobs", internalAuthMiddleware, internalRateLimiter, jobsRouter);
	// Staging test data (pharmacies around Ikeja and Ikotun). Only exists when SEED_ENABLED=true
	if (process.env.SEED_ENABLED === "true") apiRouter.use("/internal/admin/seed", internalAuthMiddleware, internalRateLimiter, seedRouter);

	app.use("/api/v1/merchant", apiRouter);
}
