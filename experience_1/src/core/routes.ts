import express, { Application, Router} from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "../config/swagger";

import RouteGroup from "express-route-grouping";
const root = new RouteGroup("/", Router());

import healthRouter from "../modules/health/Health.route";
import specialityRouter from "../modules/speciality/Speciality.route";
import userTypeRouter from "../modules/user_types/UserType.route";
import userAuthRouter from "../modules/user_auth/UserAuth.route";
import permissionRouter from "../modules/permission/Permission.route";
import appoinmentRouter, { doctorAppointmentsRouter } from "../modules/appointment/Appointment.route"
import consumerProfileRouter from "../modules/consumer_profile/ConsumerProfile.route";
import doctorProfileRouter from "../modules/doctor_profile/DoctorProfile.route";
import doctorSettingsRouter from "../modules/doctor_settings/DoctorSettings.route";
import doctorRatesRouter from "../modules/doctor_rates/DoctorRates.route";
import doctorHealthPackageRouter from "../modules/doctor_health_packages/DoctorHealthPackage.route";
import doctorReviewRouter from "../modules/doctor_reviews/DoctorReview.route";
import doctorAvailabilityRouter from "../modules/availability/Availability.route";
import { anyAvailabilityRouter, consultantsRouter, consultationTypesRouter, favoritesRouter, reviewVotesRouter } from "../modules/consultants/Consultants.route";
import doctorFinancesRouter from "../modules/finances/Finances.route";
import walletRouter from "../modules/wallet/Wallet.route";
import messagingRouter from "../modules/messaging/Messaging.route";
import doctorHomeRouter from "../modules/doctor_home/DoctorHome.route";
import doctorNotificationsRouter from "../modules/notifications/Notifications.route";
import patientNotificationsRouter from "../modules/notifications/PatientNotifications.route";
import homeRouter from "../modules/home/Home.route";
import healthPackagesRouter from "../modules/health_packages/HealthPackages.route";
import drugstoreRouter from "../modules/drugstore/Drugstore.route";
import paymentsRouter from "../modules/payments/Payments.route";
import reconciliationRouter from "../modules/payments/Reconciliation.route";
import jobsRouter from "../modules/jobs/Jobs.route";
import seedRouter from "../modules/seed/Seed.route";
import { internalAuthMiddleware } from "../middlewares/internal-auth.middleware";

export default function (app: Application) {
	app.use(cors());
	app.use(express.json());
	app.use(express.urlencoded({ extended: true }));
	app.use(helmet());
	app.use(cookieParser());

	app.get("/api-docs.json", (_req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.send(swaggerSpec);
	});
	app.use(
		"/api-docs",
		swaggerUi.serve,
		swaggerUi.setup(swaggerSpec, { explorer: true, swaggerOptions: { persistAuthorization: true } })
	);

	root.group("api/v1/main/", (router) => {
		router.use("/auth", userAuthRouter);
		router.use("/health", healthRouter);
		router.use("/specialities", specialityRouter);
		router.use("/user-types", userTypeRouter);
		router.use("/permissions", permissionRouter);
		router.use("/appointments", appoinmentRouter);
		router.use("/consumer", consumerProfileRouter);
		router.use("/doctor", doctorProfileRouter);
		router.use("/doctor", doctorSettingsRouter);
		router.use("/doctor", doctorRatesRouter);
		router.use("/doctor", doctorHealthPackageRouter);
		router.use("/doctor", doctorReviewRouter);
		router.use("/doctor", doctorAvailabilityRouter);
		router.use("/doctor", doctorAppointmentsRouter);
		router.use("/doctor/finances", doctorFinancesRouter);
		router.use("/doctor/notifications", doctorNotificationsRouter);
		router.use("/notifications", patientNotificationsRouter);
		router.use("/messages", messagingRouter);
		router.use("/doctor", doctorHomeRouter);
		router.use("/wallet", walletRouter);
		router.use("/consultants", consultantsRouter);
		router.use("/consultation-types", consultationTypesRouter);
		router.use("/availability", anyAvailabilityRouter);
		router.use("/favorites", favoritesRouter);
		router.use("/health-packages", healthPackagesRouter);
		router.use("/home", homeRouter);
		router.use("/reviews", reviewVotesRouter);
		router.use("/drugstore", drugstoreRouter);
		router.use("/payments", paymentsRouter);
		// Admin read-only reports, protected by the internal signature until the admin login exists
		router.use("/admin/reconciliation", internalAuthMiddleware, reconciliationRouter);
		router.use("/admin/jobs", internalAuthMiddleware, jobsRouter);
		// Staging test data (appointment requests for the doctor app). Only exists when SEED_ENABLED=true
		if (process.env.SEED_ENABLED === "true") router.use("/admin/seed", internalAuthMiddleware, seedRouter);
	});

	app.use(root.export());
}
