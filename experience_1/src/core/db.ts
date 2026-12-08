import { Dialect } from "sequelize";
import * as dotenv from "dotenv";
import * as path from "path";
import { Sequelize } from "sequelize-typescript";
import { User } from "../modules/users/User.model";
import { UserAuth } from "../modules/user_auth/UserAuth.model";
import { UserType } from "../modules/user_types/UserType.model";
import { UserToken } from "../modules/user_token/UserToken.model";
import { UserVerification } from "../modules/user_verification/UserVerification.model";
import { UserProfile } from "../modules/user_profile/UserProfile.model";
import { DoctorProfile } from "../modules/doctor_profile/DoctorProfile.model";
import { EducationalHistory } from "../modules/educational_history/EducationalHistory.model";
import { WorkHistory } from "../modules/work_history/WorkHistory.model";
import { Permission } from "../modules/permission/Permission.model";
import { UserTypePermission } from "../modules/user_type_permission/UserTypePermission.model";
import { Speciality } from "../modules/speciality/Speciality.model";
import { UserSpeciality } from "../modules/user_specialities/UserSpecialities.model";
import { Appointment } from "../modules/appointment/Appointment.model";
import { ConsultationType } from "../modules/consultation_type/ConsultationType.model";
import { DoctorSettings } from "../modules/doctor_settings/DoctorSettings.model";
import { DoctorDeviceToken } from "../modules/doctor_settings/DoctorDeviceToken.model";
import { DoctorConsultationRate } from "../modules/doctor_rates/DoctorConsultationRate.model";
import { DoctorSubscriptionPlan } from "../modules/doctor_rates/DoctorSubscriptionPlan.model";
import { DoctorHealthPackage } from "../modules/doctor_health_packages/DoctorHealthPackage.model";
import { DoctorReview } from "../modules/doctor_reviews/DoctorReview.model";
import { DoctorReviewReply } from "../modules/doctor_reviews/DoctorReviewReply.model";
import { DoctorReviewStat } from "../modules/doctor_reviews/DoctorReviewStat.model";
import { DrugstoreCart } from "../modules/drugstore/DrugstoreCart.model";
import { DrugstoreCartItem } from "../modules/drugstore/DrugstoreCartItem.model";
import { DrugstoreOrder } from "../modules/drugstore/DrugstoreOrder.model";
import { DrugstoreOrderItem } from "../modules/drugstore/DrugstoreOrderItem.model";
import { DrugstoreOrderStatusHistory } from "../modules/drugstore/DrugstoreOrderStatusHistory.model";
import { DrugstoreSyncEvent } from "../modules/drugstore/DrugstoreSyncEvent.model";
import { DrugstoreAddress } from "../modules/drugstore/DrugstoreAddress.model";
import { DrugstorePrescription } from "../modules/drugstore/DrugstorePrescription.model";
import { DrugstoreWallet } from "../modules/drugstore/DrugstoreWallet.model";
import { DrugstoreWalletTransaction } from "../modules/drugstore/DrugstoreWalletTransaction.model";
import { DrugstoreSavedCard } from "../modules/drugstore/DrugstoreSavedCard.model";
import { ensureSpecialitySeedData } from "../modules/speciality/Speciality.seed";
import { applicationConfig } from "../config";
import { DrugstorePayment } from "../modules/payments/DrugstorePayment.model";
import { DrugstoreRefund } from "../modules/payments/DrugstoreRefund.model";
import { ReconciliationReport } from "../modules/payments/ReconciliationReport.model";
import { PaymentWebhookEvent } from "../modules/payments/PaymentWebhookEvent.model";
import { UnmatchedPayment } from "../modules/payments/UnmatchedPayment.model";
import { IdempotencyKey } from "../modules/payments/IdempotencyKey.model";
import { DoctorAvailabilityRule } from "../modules/availability/DoctorAvailabilityRule.model";
import { DoctorAvailabilityOverride } from "../modules/availability/DoctorAvailabilityOverride.model";
import { AppointmentEvent } from "../modules/appointment/AppointmentEvent.model";
import { ensureFinanceSchema } from "./finance-migrations";
import { ensureNotificationSchema } from "./notification-migrations";
import { ensureMessagingSchema } from "./messaging-migrations";
import { ensurePerformanceSchema } from "./performance-migrations";
import { Conversation } from "../modules/messaging/Conversation.model";
import { Message } from "../modules/messaging/Message.model";
import { MessageAttachment } from "../modules/messaging/MessageAttachment.model";
import { UserDeviceToken } from "../modules/messaging/UserDeviceToken.model";
import { DoctorNotification } from "../modules/notifications/DoctorNotification.model";
import { PatientNotification } from "../modules/notifications/PatientNotification.model";
import { DoctorWallet } from "../modules/finances/DoctorWallet.model";
import { DoctorEarning } from "../modules/finances/DoctorEarning.model";
import { DoctorWalletTransaction } from "../modules/finances/DoctorWalletTransaction.model";
import { DoctorWithdrawal } from "../modules/finances/DoctorWithdrawal.model";
import { ensureAppointmentSchema, ensureConsultantSchema, ensureHealthPackageSchema } from "./appointment-migrations";
import { HealthPackagePurchase } from "../modules/health_packages/HealthPackagePurchase.model";
import { installAuthUserCacheHooks } from "../utils/authUserCache";
import { installDirectoryHooks } from "../modules/consultants/DoctorDirectory.hooks";
import { DoctorDirectory } from "../modules/consultants/DoctorDirectory.model";
import { ConsumerFavoriteDoctor } from "../modules/consultants/ConsumerFavoriteDoctor.model";
import { DoctorReviewVote } from "../modules/doctor_reviews/DoctorReviewVote.model";
import { ensureOrderRefundColumns, ensureOrderServiceChargeColumn, ensurePaymentTables } from "./migrations";
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const connection = async () => {
	const user_mod = [User, UserAuth, UserType, UserToken, UserVerification];
	const extra_user_mod = [UserProfile, DoctorProfile, EducationalHistory, WorkHistory];
	const permission_mod = [Permission, UserTypePermission];
	const medic_mod = [Speciality, UserSpeciality, Appointment, ConsultationType, DoctorAvailabilityRule, DoctorAvailabilityOverride, AppointmentEvent];
	const doctor_settings_mod = [DoctorSettings, DoctorDeviceToken, DoctorConsultationRate, DoctorSubscriptionPlan, DoctorHealthPackage];
	const doctor_reviews_mod = [DoctorReview, DoctorReviewReply, DoctorReviewStat, DoctorReviewVote];
	const consultant_mod = [DoctorDirectory, ConsumerFavoriteDoctor, HealthPackagePurchase];
	const finance_mod = [DoctorWallet, DoctorEarning, DoctorWalletTransaction, DoctorWithdrawal];
	const notification_mod = [DoctorNotification, PatientNotification];
	const messaging_mod = [Conversation, Message, MessageAttachment, UserDeviceToken];
	const drugstore_mod = [
		DrugstoreCart,
		DrugstoreCartItem,
		DrugstoreOrder,
		DrugstoreOrderItem,
		DrugstoreOrderStatusHistory,
		DrugstoreSyncEvent,
		DrugstoreAddress,
		DrugstorePrescription,
		DrugstoreWallet,
		DrugstoreWalletTransaction,
		DrugstoreSavedCard,
		DrugstorePayment,
		DrugstoreRefund,
		ReconciliationReport,
		PaymentWebhookEvent,
		UnmatchedPayment,
		IdempotencyKey,
	];
	const models = [...user_mod, ...extra_user_mod, ...permission_mod, ...medic_mod, ...doctor_settings_mod, ...doctor_reviews_mod, ...consultant_mod, ...finance_mod, ...notification_mod, ...messaging_mod, ...drugstore_mod];
	const dbHost = process.env.EXPERIENCE1_DB_HOST || process.env.DB_HOST;
	const dbPort = Number(process.env.EXPERIENCE1_DB_PORT || process.env.DB_PORT || 5432);
	const dbUsername = process.env.EXPERIENCE1_DB_USERNAME || process.env.DB_USERNAME;
	const dbPassword = process.env.EXPERIENCE1_DB_PASSWORD || process.env.DB_PASSWORD;
	const dbName = process.env.EXPERIENCE1_DB_NAME || process.env.DB_NAME;

	const dialectOptions = applicationConfig.db.sslEnabled
		? {
				ssl: {
					require: true,
					rejectUnauthorized: applicationConfig.db.rejectUnauthorized,
				},
		  }
		: undefined;

	const sequelize = new Sequelize({
		dialect: "postgres" as Dialect,
		host: dbHost,
		port: dbPort,
		username: dbUsername,
		password: dbPassword,
		database: dbName,
		// Log only slow statements (over 1s), with string values removed so tokens and emails never reach the logs
		benchmark: true,
		logging: (sql: string, ms?: number) => {
			if (typeof ms === "number" && ms > 1000) console.warn(`[SlowQuery] ${ms}ms ${sql.replace(/'(?:[^']|'')*'/g, "'?'").replace(/\s+/g, " ").slice(0, 600)}`);
		},
		// Each request that uses a transaction holds one connection until it finishes; the default of 5 is easily used up by a burst of bookings
		pool: { max: Number(process.env.DB_POOL_MAX) || 10, min: 0, acquire: 10000, idle: 10000 },
		dialectOptions,
		define: {
			underscored: true,
		},
		models: [...models],
	});

	try {
		await sequelize.authenticate();
		await ensureOrderServiceChargeColumn(sequelize);
		await ensureOrderRefundColumns(sequelize);
		await ensurePaymentTables(sequelize);
		if ((process.env.APP_ENV || process.env.NODE_ENV) !== "production" || process.env.FORCE_SYNC === "true") {
			await sequelize.sync({ alter: true });
		}
		// After the model sync, so a development database already has the new columns; production has no sync and relies on this
		await ensureAppointmentSchema(sequelize);
		await ensureSpecialitySeedData();
		await ensureConsultantSchema(sequelize);
		await ensureHealthPackageSchema(sequelize);
		await ensureFinanceSchema(sequelize);
		await ensureNotificationSchema(sequelize);
		await ensureMessagingSchema(sequelize);
		await ensurePerformanceSchema(sequelize);
		installAuthUserCacheHooks(sequelize);
		installDirectoryHooks();
		console.log("Connection has been established successfully.");
	} catch (error) {
		console.error("Unable to connect to the database:", error);
		process.exit(1);
	}
	return sequelize;
};
export default connection;
