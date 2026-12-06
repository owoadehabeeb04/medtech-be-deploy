import { DataTypes } from "sequelize";
import { Sequelize } from "sequelize-typescript";

const ACTIVE = `'awaiting_payment','pending','confirmed','checked_in','in_progress'`;

/**
 * Appointments: new columns, new statuses, new tables, and the constraints that make a double booking impossible.
 * Production does not auto-sync, so everything is created here. Every step can run again safely, and it runs AFTER the model sync
 * so a development database already has the columns. A step that fails is logged and the others still run, except that the
 * overlap guard falls back to a plain unique index if the btree_gist extension is not available.
 */
export async function ensureAppointmentSchema(sequelize: Sequelize): Promise<void> {
	const queryInterface = sequelize.getQueryInterface();
	let columns: Record<string, unknown>;
	try {
		columns = await queryInterface.describeTable("appointments");
	} catch (error: any) {
		if (/does not exist|No description found/i.test(error?.message || "")) return;
		throw error;
	}

	const wanted: Record<string, any> = {
		booking_code: { type: DataTypes.STRING(8), allowNull: true },
		ends_at: { type: DataTypes.DATE, allowNull: true },
		duration_minutes: { type: DataTypes.INTEGER, allowNull: true },
		patient_kind: { type: DataTypes.STRING(12), allowNull: true },
		symptoms: { type: DataTypes.JSONB, allowNull: true },
		rate_kobo: { type: DataTypes.INTEGER, allowNull: true },
		service_charge_kobo: { type: DataTypes.INTEGER, allowNull: true },
		total_kobo: { type: DataTypes.INTEGER, allowNull: true },
		paid_kobo: { type: DataTypes.INTEGER, allowNull: true },
		refunded_kobo: { type: DataTypes.INTEGER, allowNull: true },
		payment_id: { type: DataTypes.UUID, allowNull: true },
		hold_expires_at: { type: DataTypes.DATE, allowNull: true },
		paid_at: { type: DataTypes.DATE, allowNull: true },
		accepted_at: { type: DataTypes.DATE, allowNull: true },
		declined_at: { type: DataTypes.DATE, allowNull: true },
		cancelled_at: { type: DataTypes.DATE, allowNull: true },
		cancelled_by: { type: DataTypes.STRING(10), allowNull: true },
		cancel_reason_code: { type: DataTypes.STRING(40), allowNull: true },
		cancel_reason_note: { type: DataTypes.TEXT, allowNull: true },
		reschedule_count: { type: DataTypes.INTEGER, allowNull: true },
		started_at: { type: DataTypes.DATE, allowNull: true },
		completed_at: { type: DataTypes.DATE, allowNull: true },
	};
	for (const [name, definition] of Object.entries(wanted)) {
		if (!columns[name]) await queryInterface.addColumn("appointments", name, definition);
	}

	// New statuses. Look the enum's real name up; never stop the server from starting over it.
	try {
		const [rows]: any = await sequelize.query(
			`SELECT data_type, udt_name FROM information_schema.columns WHERE table_name = 'appointments' AND column_name = 'status' LIMIT 1`
		);
		const column = rows?.[0];
		if (column && column.data_type === "USER-DEFINED" && /^[a-zA-Z0-9_]+$/.test(column.udt_name)) {
			for (const value of ["awaiting_payment", "declined", "expired"]) {
				await sequelize.query(`ALTER TYPE "${column.udt_name}" ADD VALUE IF NOT EXISTS '${value}'`);
			}
		}
	} catch (error: any) {
		console.error("[Migration] Could not add the new appointment statuses:", error?.message || error);
	}

	// New tables (sync creates a missing table and never alters an existing one)
	const { DoctorAvailabilityRule } = await import("../modules/availability/DoctorAvailabilityRule.model");
	const { DoctorAvailabilityOverride } = await import("../modules/availability/DoctorAvailabilityOverride.model");
	const { AppointmentEvent } = await import("../modules/appointment/AppointmentEvent.model");
	for (const model of [DoctorAvailabilityRule, DoctorAvailabilityOverride, AppointmentEvent]) await model.sync();

	const statements = [
		// A doctor changed their fee while this booking was still unpaid: what it cost before, and when it changed
		`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS previous_total_kobo integer`,
		`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS price_changed_at timestamptz`,
		`CREATE UNIQUE INDEX IF NOT EXISTS appointments_booking_code_unique ON appointments (booking_code) WHERE booking_code IS NOT NULL`,
		// My Appointments: a patient's list, newest/oldest first
		`CREATE INDEX IF NOT EXISTS appointments_patient_date_idx ON appointments (appointment_booked_by, schedule_date DESC)`,
		// Doctor's schedule by day / month, only the bookings that take up time
		`CREATE INDEX IF NOT EXISTS appointments_doctor_active_date_idx ON appointments (medic_id, schedule_date) WHERE status IN (${ACTIVE})`,
		// Doctor's request list
		`CREATE INDEX IF NOT EXISTS appointments_doctor_status_date_idx ON appointments (medic_id, status, schedule_date)`,
		// Jobs: release expired holds, auto-decline unanswered requests
		`CREATE INDEX IF NOT EXISTS appointments_hold_expiry_idx ON appointments (hold_expires_at) WHERE status = 'awaiting_payment'`,
		`CREATE INDEX IF NOT EXISTS appointments_pending_created_idx ON appointments (created_at) WHERE status = 'pending'`,
		// One patient (person) cannot hold the same time twice, whichever doctor. Different people (a child and a parent) can.
		`CREATE UNIQUE INDEX IF NOT EXISTS appointments_patient_person_slot_unique ON appointments (appointment_booked_by, lower(patient_name), schedule_date) WHERE ends_at IS NOT NULL AND status IN (${ACTIVE})`,
		`CREATE INDEX IF NOT EXISTS doctor_availability_rules_doctor_weekday_idx ON doctor_availability_rules (doctor_id, weekday)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS doctor_availability_overrides_doctor_date_unique ON doctor_availability_overrides (doctor_id, local_date)`,
		`CREATE INDEX IF NOT EXISTS appointment_events_appointment_idx ON appointment_events (appointment_id, created_at)`,
		`CREATE INDEX IF NOT EXISTS appointment_events_unsent_idx ON appointment_events (id) WHERE notify_to IS NOT NULL AND notified_at IS NULL`,
		`DO $$ BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_end_after_start') THEN
				ALTER TABLE appointments ADD CONSTRAINT appointments_end_after_start CHECK (ends_at IS NULL OR ends_at > schedule_date);
			END IF;
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doctor_availability_rules_range_valid') THEN
				ALTER TABLE doctor_availability_rules ADD CONSTRAINT doctor_availability_rules_range_valid
					CHECK (weekday BETWEEN 0 AND 6 AND start_minute >= 0 AND end_minute <= 1440 AND start_minute < end_minute);
			END IF;
		END $$`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error: any) {
			console.error("[Migration] appointments:", error?.message || error);
		}
	}

	// A refund may now belong to an appointment instead of an order, and a wallet transaction may be a consultation fee
	const moneyStatements = [
		`ALTER TABLE drugstore_refunds ALTER COLUMN order_id DROP NOT NULL`,
		// the consultation reasons are longer than the old 30 character limit
		`ALTER TABLE drugstore_refunds ALTER COLUMN reason_code TYPE varchar(60)`,
		`ALTER TABLE drugstore_refunds ADD COLUMN IF NOT EXISTS appointment_id integer`,
		`ALTER TABLE drugstore_wallet_transactions ADD COLUMN IF NOT EXISTS appointment_id integer`,
		`CREATE INDEX IF NOT EXISTS drugstore_refunds_appointment_idx ON drugstore_refunds (appointment_id) WHERE appointment_id IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS drugstore_wallet_tx_appointment_idx ON drugstore_wallet_transactions (appointment_id) WHERE appointment_id IS NOT NULL`,
		`DO $$ BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'drugstore_refunds_one_subject') THEN
				ALTER TABLE drugstore_refunds ADD CONSTRAINT drugstore_refunds_one_subject CHECK ((order_id IS NOT NULL) <> (appointment_id IS NOT NULL));
			END IF;
		END $$`,
	];
	for (const statement of moneyStatements) {
		try {
			await sequelize.query(statement);
		} catch (error: any) {
			console.error("[Migration] appointment money columns:", error?.message || error);
		}
	}

	// The guard that makes a double booking impossible: one doctor cannot have two overlapping active bookings. Legacy rows
	// (no ends_at) are left out, otherwise an open-ended range would overlap everything.
	try {
		const [exists]: any = await sequelize.query(`SELECT 1 FROM pg_constraint WHERE conname = 'appointments_doctor_no_overlap' LIMIT 1`);
		if (!exists?.length) {
			await sequelize.query(`CREATE EXTENSION IF NOT EXISTS btree_gist`);
			await sequelize.query(
				`ALTER TABLE appointments ADD CONSTRAINT appointments_doctor_no_overlap EXCLUDE USING gist (medic_id WITH =, tstzrange(schedule_date, ends_at) WITH &&) WHERE (ends_at IS NOT NULL AND status IN (${ACTIVE}))`
			);
		}
	} catch (error: any) {
		console.error("[Migration] Overlap constraint unavailable, using the unique-start fallback:", error?.message || error);
		try {
			await sequelize.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS appointments_doctor_slot_unique ON appointments (medic_id, schedule_date) WHERE ends_at IS NOT NULL AND status IN (${ACTIVE})`
			);
		} catch (inner: any) {
			console.error("[Migration] Fallback unique index failed:", inner?.message || inner);
		}
	}
}

/**
 * The consultant list: the directory read model, favourites, review votes, and the indexes each list sort needs. Runs after the
 * model sync (see db.ts). The directory is filled once here so a first start after the upgrade already lists the doctors.
 */
export async function ensureConsultantSchema(sequelize: Sequelize): Promise<void> {
	const { DoctorDirectory } = await import("../modules/consultants/DoctorDirectory.model");
	const { ConsumerFavoriteDoctor } = await import("../modules/consultants/ConsumerFavoriteDoctor.model");
	const { DoctorReviewVote } = await import("../modules/doctor_reviews/DoctorReviewVote.model");
	for (const model of [DoctorDirectory, ConsumerFavoriteDoctor, DoctorReviewVote]) await model.sync();

	const queryInterface = sequelize.getQueryInterface();
	try {
		const reviewColumns: Record<string, unknown> = await queryInterface.describeTable("doctor_reviews");
		if (!reviewColumns.helpful_count) await queryInterface.addColumn("doctor_reviews", "helpful_count", { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 });
	} catch (error: any) {
		console.error("[Migration] doctor_reviews.helpful_count:", error?.message || error);
	}

	const statements = [
		// One index per list order, each partial on is_listed so unlisted doctors never cost anything. Sort + id is the keyset cursor.
		`CREATE INDEX IF NOT EXISTS doctor_directory_top_idx ON doctor_directory (rating_avg DESC, review_count DESC, doctor_id) WHERE is_listed`,
		`CREATE INDEX IF NOT EXISTS doctor_directory_rating_asc_idx ON doctor_directory (rating_avg, doctor_id) WHERE is_listed`,
		`CREATE INDEX IF NOT EXISTS doctor_directory_rating_desc_idx ON doctor_directory (rating_avg DESC, doctor_id) WHERE is_listed`,
		`CREATE INDEX IF NOT EXISTS doctor_directory_price_asc_idx ON doctor_directory (rate_kobo, doctor_id) WHERE is_listed`,
		`CREATE INDEX IF NOT EXISTS doctor_directory_price_desc_idx ON doctor_directory (rate_kobo DESC, doctor_id) WHERE is_listed`,
		`CREATE INDEX IF NOT EXISTS doctor_directory_types_gin ON doctor_directory USING gin (consultation_type_keys) WHERE is_listed`,
		`CREATE UNIQUE INDEX IF NOT EXISTS consumer_favorite_doctors_unique ON consumer_favorite_doctors (user_id, doctor_id)`,
		`CREATE INDEX IF NOT EXISTS consumer_favorite_doctors_user_idx ON consumer_favorite_doctors (user_id, created_at DESC, id DESC)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS doctor_review_votes_unique ON doctor_review_votes (review_id, user_id)`,
		// Reviews, every order the review screen offers (newest/oldest use the existing doctor_id, created_at, id index)
		`CREATE INDEX IF NOT EXISTS doctor_reviews_doctor_rating_idx ON doctor_reviews (doctor_id, rating, created_at, id)`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error: any) {
			console.error("[Migration] consultants:", error?.message || error);
		}
	}

	// Name search. Needs the pg_trgm extension; without it the search still works (a scan of this small table).
	try {
		await sequelize.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
		await sequelize.query(`CREATE INDEX IF NOT EXISTS doctor_directory_name_trgm_idx ON doctor_directory USING gin (lower(display_name) gin_trgm_ops) WHERE is_listed`);
	} catch (error: any) {
		console.warn("[Migration] pg_trgm unavailable, consultant name search will scan:", error?.message || error);
	}

	try {
		const { DoctorDirectoryService } = await import("../modules/consultants/DoctorDirectory.service");
		await DoctorDirectoryService.refreshAll();
	} catch (error: any) {
		console.error("[Migration] directory backfill:", error?.message || error);
	}
}

/** Health packages bought by patients, the indexes the package list sorts need, and quick lookups of the payments that belong to a booking or a purchase. */
export async function ensureHealthPackageSchema(sequelize: Sequelize): Promise<void> {
	const { HealthPackagePurchase } = await import("../modules/health_packages/HealthPackagePurchase.model");
	await HealthPackagePurchase.sync();
	const statements = [
		`CREATE UNIQUE INDEX IF NOT EXISTS health_package_purchases_code_unique ON health_package_purchases (code)`,
		// One paid purchase per person per package, and one open attempt at a time
		`CREATE UNIQUE INDEX IF NOT EXISTS health_package_purchases_paid_unique ON health_package_purchases (buyer_id, package_id) WHERE status = 'paid'`,
		`CREATE UNIQUE INDEX IF NOT EXISTS health_package_purchases_open_unique ON health_package_purchases (buyer_id, package_id) WHERE status = 'awaiting_payment'`,
		`CREATE INDEX IF NOT EXISTS health_package_purchases_buyer_paid_idx ON health_package_purchases (buyer_id, paid_at DESC, id DESC) WHERE status = 'paid'`,
		`CREATE INDEX IF NOT EXISTS doctor_health_packages_newest_idx ON doctor_health_packages (created_at DESC, id DESC) WHERE is_active = true AND deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS doctor_health_packages_price_asc_idx ON doctor_health_packages (price_kobo, id) WHERE is_active = true AND deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS doctor_health_packages_price_desc_idx ON doctor_health_packages (price_kobo DESC, id) WHERE is_active = true AND deleted_at IS NULL`,
		// Finding the payments of one appointment / purchase without scanning the payments table
		`CREATE INDEX IF NOT EXISTS drugstore_payments_appointment_meta_idx ON drugstore_payments ((metadata->>'appointmentId')) WHERE purpose = 'appointment'`,
		`CREATE INDEX IF NOT EXISTS drugstore_payments_purchase_meta_idx ON drugstore_payments ((metadata->>'purchaseId')) WHERE purpose = 'health_package'`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error: any) {
			console.error("[Migration] health packages:", error?.message || error);
		}
	}
}
