import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../config";

/**
 * Doctor earnings and withdrawals, and the patient wallet's friendlier history. Production does not auto-sync, so the tables, constraints
 * and indexes are created here. Every step can run again safely and a failing step is logged without stopping the others.
 */
export async function ensureFinanceSchema(sequelize: Sequelize): Promise<void> {
	const { DoctorWallet } = await import("../modules/finances/DoctorWallet.model");
	const { DoctorEarning } = await import("../modules/finances/DoctorEarning.model");
	const { DoctorWalletTransaction } = await import("../modules/finances/DoctorWalletTransaction.model");
	const { DoctorWithdrawal } = await import("../modules/finances/DoctorWithdrawal.model");
	await DoctorWallet.sync();
	await DoctorEarning.sync();
	await DoctorWalletTransaction.sync();
	await DoctorWithdrawal.sync();

	const holdHours = Number(applicationConfig.finance?.earningsHoldHours ?? 24);
	const statements = [
		`CREATE EXTENSION IF NOT EXISTS pg_trgm`,
		// A doctor's balance can never go below zero, whatever the code does
		`DO $$ BEGIN ALTER TABLE doctor_wallets ADD CONSTRAINT doctor_wallets_non_negative CHECK (available_kobo >= 0); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// Earned once per consultation, however often it is completed or the release job runs
		`CREATE UNIQUE INDEX IF NOT EXISTS doctor_earnings_appointment_unique ON doctor_earnings (appointment_id)`,
		`CREATE INDEX IF NOT EXISTS doctor_earnings_due_idx ON doctor_earnings (release_at) WHERE status = 'pending'`,
		`CREATE INDEX IF NOT EXISTS doctor_earnings_doctor_pending_idx ON doctor_earnings (doctor_id) WHERE status = 'pending'`,
		`DO $$ BEGIN ALTER TABLE doctor_earnings ADD CONSTRAINT doctor_earnings_positive CHECK (amount_kobo > 0); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// The ledger: the doctor's history (newest first, keyset) and the search box
		`CREATE INDEX IF NOT EXISTS doctor_wallet_tx_history_idx ON doctor_wallet_transactions (doctor_id, created_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS doctor_wallet_tx_description_trgm ON doctor_wallet_transactions USING gin (description gin_trgm_ops)`,
		`DO $$ BEGIN ALTER TABLE doctor_wallet_transactions ADD CONSTRAINT doctor_wallet_tx_positive CHECK (amount_kobo > 0); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// One payout in flight per doctor, enforced by the database
		`CREATE UNIQUE INDEX IF NOT EXISTS doctor_withdrawals_one_pending ON doctor_withdrawals (doctor_id) WHERE status = 'pending'`,
		`CREATE INDEX IF NOT EXISTS doctor_withdrawals_history_idx ON doctor_withdrawals (doctor_id, created_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS doctor_withdrawals_pending_idx ON doctor_withdrawals (created_at) WHERE status = 'pending'`,
		`DO $$ BEGIN ALTER TABLE doctor_withdrawals ADD CONSTRAINT doctor_withdrawals_amounts CHECK (amount_kobo > 0 AND total_kobo >= amount_kobo); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// Patient wallet history: a "kind" for new rows (older rows are worked out from their order/appointment), and the paging index
		`ALTER TABLE drugstore_wallet_transactions ADD COLUMN IF NOT EXISTS kind VARCHAR(30)`,
		`CREATE INDEX IF NOT EXISTS drugstore_wallet_tx_history_idx ON drugstore_wallet_transactions (wallet_id, created_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS drugstore_wallet_tx_appointment_idx ON drugstore_wallet_transactions (appointment_id) WHERE appointment_id IS NOT NULL`,
		// Consultations that were completed before this existed and have not been counted yet
		`INSERT INTO doctor_earnings (doctor_id, appointment_id, amount_kobo, status, reason, release_at, created_at, updated_at)
		 SELECT a.medic_id, a.id, a.rate_kobo, 'pending', 'completed', COALESCE(a.completed_at, now()) + make_interval(hours => ${Math.max(Math.floor(holdHours), 0)}), now(), now()
		   FROM appointments a
		  WHERE a.status = 'completed' AND COALESCE(a.paid_kobo, 0) > 0 AND COALESCE(a.refunded_kobo, 0) = 0 AND COALESCE(a.rate_kobo, 0) > 0
		 ON CONFLICT (appointment_id) DO NOTHING`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error: any) {
			console.error("[Migration] finance:", error?.message || error);
		}
	}
}
