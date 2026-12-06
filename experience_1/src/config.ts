import * as dotenv from "dotenv";
import * as path from "path";
dotenv.config({ path: path.resolve(__dirname, "../.env") });

export type Configuration = {
	serverPort?: number;
	isProduction?: boolean;
	db: {
		sslEnabled: boolean;
		rejectUnauthorized: boolean;
	};
	redis: {
		url?: string;
		host?: string;
		port?: number;
		password?: string;
	};
	tokenSecret: string;
	refreshTokenSecret: string;
	tokenExpirationTime: number;
	refreshTokenExpirationTime: number;
	bcryptSaltRound?: number;
	redisExpirationTime?: number;
	connectionTimeout?: number;
	rateLimitOptions?: {
		duration: number;
		maxRequestsPerMinute: number;
	};
	encryption: {
		enabled: boolean;
		algorithm: string;
		keyLength: number;
		ivLength: number;
		password?: string;
		salt?: string;
	};
	brevo: {
		apiKey: string;
		senderEmail: string;
		senderName?: string;
		baseUrl?: string;
	};
	awsOptions: {
		region: string;
		accessKey: string;
		secretKey: string;
		s3BucketName: string;
	};
	otpExpiration?: number;
	url: {
		baseApi: string;
		baseApp: string;
	};
	googleOauthOption?: {
		clientId: string;
		projectName: string;
		authUri: string;
		tokenUri: string;
		authProviderX509CertUrl: string;
		clientSecret: string;
		redirectUri: string;
		javascriptOrigins: string;
	};
	merchantIntegration?: {
		baseUrl: string;
		keyId: string;
		secret: string;
		timeoutMs: number;
		syncWorker?: {
			enabled: boolean;
			pollIntervalMs: number;
			batchSize: number;
			maxAttempts: number;
			baseRetryDelayMs: number;
			maxRetryDelayMs: number;
		};
	};
	paystack?: {
		secretKey: string;
		publicKey?: string;
		callbackUrl?: string;
	};
	cardEncryption?: {
		key: string;
	};
	// Paga (payments are moving here from Paystack). Same Paga account as the merchant service; keys come from the Business Portal.
	paga?: {
		env: "test" | "live";
		publicKey: string;
		secretKey: string;
		hashKey: string;
		timeoutMs: number;
		checkoutUrl: string;
		checkoutVerifyUrl: string;
		// Business API (bank list, name check, payouts to doctors). Separate keys from Checkout.
		businessPrincipal: string;
		businessCredentials: string;
		businessUrl: string;
		bankListCacheMs: number;
		nameLookupAmountKobo: number;
	};
	finance?: {
		// Hours between a consultation being completed and the doctor being able to withdraw that money
		earningsHoldHours: number;
		// The bank account name must match the doctor's own name
		requireNameMatch: boolean;
		// Wallet top-up limits, in kobo
		topUpMinKobo: number;
		topUpMaxKobo: number;
		topUpPresetsKobo: number[];
		// A payout still pending after this many minutes is flagged
		payoutStuckMinutes: number;
	};
	jobs?: {
		enabled: boolean;
		prefix: string;
	};
	reconciliation?: {
		enabled: boolean;
		hour: number;
		checkIntervalMs: number;
		opsAlertEmail: string;
	};
	appointments?: {
		timezone: string;
		slotMinutes: number;
		minLeadMinutes: number;
		maxAdvanceDays: number;
		holdMinutes: number;
		serviceChargeBps: number;
		doctorResponseHours: number;
		doctorResponseCutoffMinutes: number;
		patientFullRefundHours: number;
		patientPartialRefundHours: number;
		patientRescheduleMinHours: number;
		patientRescheduleMax: number;
		startEarlyMinutes: number;
	};
	payments?: {
		publicBaseUrl: string;
		walletFundingProvider: string;
		orderPaymentProvider: string;
		// Where Paga sends the customer's browser after paying; the page there lets them return to the app
		returnUrl: string;
		appDeepLink: string;
		pendingExpiryMinutes: number;
		lateSuccessWindowDays: number;
		sweeperEnabled: boolean;
		sweeperIntervalMs: number;
		sweeperMinAgeMs: number;
		trustSignedCallbackWhenVerifyUnavailable: boolean;
	};
};

export const applicationConfig: Configuration = {
	serverPort: Number(process.env.PORT || process.env.APP_PORT) || 6200,
	isProduction: process.env.APP_ENV === "production" || false,
	db: {
		sslEnabled: (process.env.EXPERIENCE1_DB_SSL_ENABLED || process.env.DB_SSL_ENABLED) === "true",
		rejectUnauthorized: (process.env.EXPERIENCE1_DB_SSL_REJECT_UNAUTHORIZED || process.env.DB_SSL_REJECT_UNAUTHORIZED) === "true",
	},
	redis: {
		url: process.env.REDIS_URL,
		host: process.env.REDIS_HOST,
		port: +process.env.REDIS_PORT || 6379,
		password: process.env.REDIS_PASSWORD,
	},
	tokenSecret: process.env.JWT_SECRET,
	refreshTokenSecret: process.env.REF_JWT_SECRET,
	tokenExpirationTime: +process.env.JWT_EXP_TIME || 900,
	refreshTokenExpirationTime: +process.env.REF_JWT_EXP_TIME || 3600,
	redisExpirationTime: +process.env.REDIS_EXP_TIME || 300,
	bcryptSaltRound: +process.env.BCRYPT_SALT_ROUNDS || 10,
	connectionTimeout: +process.env.CONNECTION_TIMEOUT || 5000,
	rateLimitOptions: {
		duration: +process.env.RATE_LIMIT_DURATION || 60000,
		maxRequestsPerMinute: +process.env.RATE_LIMIT_MAX_REQUESTS || 300,
	},
	brevo: {
		apiKey: process.env.BREVO_API_KEY,
		senderEmail: process.env.BREVO_SENDER_EMAIL,
		senderName: process.env.BREVO_SENDER_NAME || "Quick Medic",
		baseUrl: process.env.BREVO_BASE_URL || "https://api.brevo.com",
	},
	awsOptions: {
		region: process.env.AWS_DEFAULT_REGION,
		accessKey: process.env.AWS_ACCESS_KEY_ID,
		secretKey: process.env.AWS_SECRET_ACCESS_KEY,
		s3BucketName: process.env.AWS_BUCKET,
	},
	encryption: {
		enabled: process.env.ENCRYPTION_ENABLED === "true" || false,
		algorithm: process.env.ENCRYPTION_ALGORITHM,
		keyLength: +process.env.ENCRYPTION_KEY_LENGTH || 32,
		ivLength: +process.env.ENCRYPTION_IV_LENGTH || 16,
		password: process.env.ENCRYPTION_PASSWORD,
		salt: process.env.ENCRYPTION_SALT,
	},
	otpExpiration: +process.env.OTP_EXPIRATION || 15,
	url: {
		baseApi: process.env.BASE_API_URL || "http://localhost:6200",
		baseApp: process.env.BASE_APP_URL || "http://localhost:3000",
	},
	googleOauthOption: {
		clientId: process.env.GOOGLE_CLIENT_ID,
		projectName: process.env.GOOGLE_PROJECT_NAME,
		authUri: process.env.GOOGLE_AUTH_URI,
		tokenUri: process.env.GOOGLE_TOKEN_URI,
		authProviderX509CertUrl: process.env.auth_provider_x509_cert_url,
		clientSecret: process.env.GOOGLE_CLIENT_SECRET,
		redirectUri: process.env.GOOGLE_REDIRECT_URI,
		javascriptOrigins: process.env.javascript_origins,
	},
	merchantIntegration: {
		baseUrl: process.env.MERCHANT_INTERNAL_BASE_URL || "http://localhost:3000",
		keyId: process.env.MERCHANT_INTERNAL_KEY_ID || "experience_1",
		secret: process.env.MERCHANT_INTERNAL_SECRET || "",
		timeoutMs: +process.env.MERCHANT_INTERNAL_TIMEOUT_MS || 10000,
		syncWorker: {
			enabled: process.env.DRUGSTORE_SYNC_WORKER_ENABLED !== "false",
			pollIntervalMs: +process.env.DRUGSTORE_SYNC_WORKER_INTERVAL_MS || 30000,
			batchSize: +process.env.DRUGSTORE_SYNC_WORKER_BATCH_SIZE || 10,
			maxAttempts: +process.env.DRUGSTORE_SYNC_MAX_ATTEMPTS || 8,
			baseRetryDelayMs: +process.env.DRUGSTORE_SYNC_BASE_RETRY_MS || 30000,
			maxRetryDelayMs: +process.env.DRUGSTORE_SYNC_MAX_RETRY_MS || 1800000,
		},
	},
	paystack: {
		secretKey: process.env.PAYSTACK_SECRET_KEY || "",
		publicKey: process.env.PAYSTACK_PUBLIC_KEY || "",
		callbackUrl: process.env.EXPERIENCE1_PAYSTACK_CALLBACK_URL || process.env.BASE_APP_URL || "",
	},
	cardEncryption: {
		key: process.env.DRUGSTORE_CARD_ENCRYPTION_KEY || "",
	},
	paga: {
		env: process.env.PAGA_ENV === "live" ? "live" : "test",
		publicKey: process.env.PAGA_PUBLIC_KEY || "",
		secretKey: process.env.PAGA_SECRET_KEY || "",
		hashKey: process.env.PAGA_HASH_KEY || "",
		timeoutMs: Number(process.env.PAGA_TIMEOUT_MS) || 20000,
		// Optional overrides of the Checkout hosts (local tests against a fake Paga)
		checkoutUrl: process.env.PAGA_CHECKOUT_URL || "",
		checkoutVerifyUrl: process.env.PAGA_CHECKOUT_VERIFY_URL || "",
		businessPrincipal: process.env.PAGA_BUSINESS_PRINCIPAL || "",
		businessCredentials: process.env.PAGA_BUSINESS_CREDENTIALS || "",
		businessUrl: process.env.PAGA_BUSINESS_URL || "",
		bankListCacheMs: (Number(process.env.PAGA_BANK_LIST_CACHE_MINUTES) || 60) * 60 * 1000,
		nameLookupAmountKobo: Number(process.env.PAGA_NAME_LOOKUP_AMOUNT_KOBO) || 10000,
	},
	finance: {
		earningsHoldHours: process.env.FINANCE_EARNINGS_HOLD_HOURS !== undefined && process.env.FINANCE_EARNINGS_HOLD_HOURS !== "" && Number.isFinite(Number(process.env.FINANCE_EARNINGS_HOLD_HOURS)) ? Math.max(Number(process.env.FINANCE_EARNINGS_HOLD_HOURS), 0) : 24,
		requireNameMatch: process.env.FINANCE_REQUIRE_NAME_MATCH !== "false",
		topUpMinKobo: Number(process.env.WALLET_TOPUP_MIN_KOBO) || 10000,
		topUpMaxKobo: Number(process.env.WALLET_TOPUP_MAX_KOBO) || 100000000,
		topUpPresetsKobo: [500000, 1000000, 1500000, 2000000, 5000000, 10000000],
		payoutStuckMinutes: Number(process.env.FINANCE_PAYOUT_STUCK_MINUTES) || 30,
	},
	// Background jobs run on BullMQ (Redis, see the redis block above). With no Redis they fall back to in-process timers.
	jobs: {
		enabled: process.env.JOBS_ENABLED !== "false",
		// Environments that share one Redis must use different prefixes
		prefix: process.env.JOBS_PREFIX || "medtech",
	},
	reconciliation: {
		// The daily report runs once this hour (Africa/Lagos, 0-23) has passed; a critical finding emails OPS_ALERT_EMAIL if set
		enabled: process.env.RECONCILIATION_ENABLED !== "false",
		hour: Number.isInteger(Number(process.env.RECONCILIATION_HOUR)) && process.env.RECONCILIATION_HOUR !== undefined && process.env.RECONCILIATION_HOUR !== "" ? Math.min(Math.max(Number(process.env.RECONCILIATION_HOUR), 0), 23) : 2,
		checkIntervalMs: (Number(process.env.RECONCILIATION_CHECK_INTERVAL_MINUTES) || 10) * 60 * 1000,
		opsAlertEmail: process.env.OPS_ALERT_EMAIL || "",
	},
	appointments: {
		// Wall-clock availability is read in this zone unless a doctor has their own
		timezone: process.env.APPOINTMENT_TIMEZONE || "Africa/Lagos",
		slotMinutes: Number(process.env.APPOINTMENT_SLOT_MINUTES) || 60,
		// Nobody can book a time that is closer than this. maxAdvanceDays 0 = no limit on how far ahead (set APPOINTMENT_MAX_ADVANCE_DAYS to add one)
		minLeadMinutes: Number(process.env.APPOINTMENT_MIN_LEAD_MINUTES) || 120,
		maxAdvanceDays: Number(process.env.APPOINTMENT_MAX_ADVANCE_DAYS) || 0,
		// How long a slot is held for a patient who is paying
		holdMinutes: Number(process.env.APPOINTMENT_HOLD_MINUTES) || 15,
		// Service charge on top of the doctor's rate, in basis points (750 = 7.5%). The doctor earns the full rate.
		serviceChargeBps: process.env.APPOINTMENT_SERVICE_CHARGE_BPS !== undefined && process.env.APPOINTMENT_SERVICE_CHARGE_BPS !== "" ? Number(process.env.APPOINTMENT_SERVICE_CHARGE_BPS) : 750,
		// The doctor must accept within this many hours of payment, or this many minutes before the slot, whichever is sooner
		doctorResponseHours: Number(process.env.APPOINTMENT_DOCTOR_RESPONSE_HOURS) || 12,
		doctorResponseCutoffMinutes: Number(process.env.APPOINTMENT_DOCTOR_RESPONSE_CUTOFF_MINUTES) || 120,
		// Patient cancels this many hours before the slot or earlier: everything back. Later but before patientPartialRefundHours of lead: fee back, service charge kept.
		patientFullRefundHours: Number(process.env.APPOINTMENT_FULL_REFUND_HOURS) || 24,
		patientPartialRefundHours: Number(process.env.APPOINTMENT_PARTIAL_REFUND_HOURS) || 2,
		patientRescheduleMinHours: Number(process.env.APPOINTMENT_RESCHEDULE_MIN_HOURS) || 12,
		patientRescheduleMax: Number(process.env.APPOINTMENT_RESCHEDULE_MAX) || 2,
		startEarlyMinutes: Number(process.env.APPOINTMENT_START_EARLY_MINUTES) || 15,
	},
	payments: (() => {
		const publicBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.BASE_API_URL || "http://localhost:6200").replace(/\/+$/, "");
		return {
			// Public address of THIS backend (Paga posts webhooks here). Must be reachable from the internet.
			publicBaseUrl,
			// "paga" (default) or "paystack" (emergency fallback for NEW wallet top-ups)
			walletFundingProvider: (process.env.PAYMENT_PROVIDER_WALLET_FUNDING || process.env.PAYMENT_PROVIDER || "paga").toLowerCase(),
			// "paga" (default) or "paystack" (emergency fallback for NEW order payments by card or bank transfer)
			orderPaymentProvider: (process.env.PAYMENT_PROVIDER_ORDERS || process.env.PAYMENT_PROVIDER || "paga").toLowerCase(),
			returnUrl: process.env.PAYMENT_RETURN_URL || publicBaseUrl + "/api/v1/main/payments/return",
			appDeepLink: process.env.MOBILE_APP_DEEP_LINK || "",
			// Follows Paga's own window for a transfer account (about 30 minutes) unless Paga gives an expiry
			pendingExpiryMinutes: Number(process.env.PAYMENT_PENDING_EXPIRY_MINUTES) || 30,
			lateSuccessWindowDays: Number(process.env.PAYMENT_LATE_SUCCESS_DAYS) || 7,
			sweeperEnabled: process.env.PAYMENT_SWEEPER_ENABLED !== "false",
			sweeperIntervalMs: (Number(process.env.PAYMENT_SWEEPER_INTERVAL_SECONDS) || 300) * 1000,
			sweeperMinAgeMs: (Number(process.env.PAYMENT_SWEEPER_MIN_AGE_SECONDS) || 120) * 1000,
			// Paga's docs call the signed callback "the one to trust". If Paga's verify call is unavailable, a callback with a valid
			// signature and the expected amount is still applied. Set to "false" to require a successful verify always.
			trustSignedCallbackWhenVerifyUnavailable: process.env.PAGA_TRUST_SIGNED_CALLBACK !== "false",
		};
	})(),
};
