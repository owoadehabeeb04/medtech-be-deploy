import { DataTypes } from "sequelize";
import { Sequelize } from "sequelize-typescript";

/** Keep old orders at zero: never change totals for payments already initialized. */
export async function ensureOrderServiceChargeColumn(sequelize: Sequelize): Promise<void> {
	const queryInterface = sequelize.getQueryInterface();
	let columns;
	try {
		columns = await queryInterface.describeTable("drugstore_orders");
	} catch (error: any) {
		// A new development database gets the column when models are synced.
		if (/does not exist|No description found/i.test(error?.message || "")) return;
		throw error;
	}
	if (!columns.service_charge) {
		await queryInterface.addColumn("drugstore_orders", "service_charge", {
			type: DataTypes.DECIMAL(12, 2),
			allowNull: false,
			defaultValue: 0,
		});
	}
}

/**
 * Creates the payment tables and their unique indexes. Safe to run on every start: production does not auto-sync tables,
 * so these are created explicitly. The unique indexes are what makes duplicates impossible even if the code were wrong.
 */
export async function ensurePaymentTables(sequelize: Sequelize): Promise<void> {
	const { DrugstorePayment } = await import("../modules/payments/DrugstorePayment.model");
	const { PaymentWebhookEvent } = await import("../modules/payments/PaymentWebhookEvent.model");
	const { UnmatchedPayment } = await import("../modules/payments/UnmatchedPayment.model");
	const { IdempotencyKey } = await import("../modules/payments/IdempotencyKey.model");
	const { DrugstoreRefund } = await import("../modules/payments/DrugstoreRefund.model");
	const { ReconciliationReport } = await import("../modules/payments/ReconciliationReport.model");

	// Model.sync() only creates a table that is missing; it never alters or drops an existing one.
	for (const model of [DrugstorePayment, PaymentWebhookEvent, UnmatchedPayment, IdempotencyKey, DrugstoreRefund, ReconciliationReport]) {
		await model.sync();
	}

	const statements = [
		`CREATE UNIQUE INDEX IF NOT EXISTS drugstore_payments_reference_unique ON drugstore_payments (reference)`,
		`CREATE INDEX IF NOT EXISTS drugstore_payments_status_created_idx ON drugstore_payments (status, created_at)`,
		`CREATE INDEX IF NOT EXISTS drugstore_payments_user_idx ON drugstore_payments (user_id)`,
		`CREATE INDEX IF NOT EXISTS drugstore_payments_order_idx ON drugstore_payments (order_id)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS drugstore_webhook_events_dedupe_unique ON drugstore_payment_webhook_events (provider, dedupe_key)`,
		`CREATE INDEX IF NOT EXISTS drugstore_webhook_events_reference_idx ON drugstore_payment_webhook_events (reference)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS drugstore_idempotency_scope_key_unique ON drugstore_idempotency_keys (scope, key)`,
		// One reconciliation report per day
		`CREATE UNIQUE INDEX IF NOT EXISTS drugstore_reconciliation_run_date_unique ON drugstore_reconciliation_reports (run_date)`,
		// Refunds: one per cause (trigger_key), always a positive amount, quick lookups by order and by customer
		`CREATE UNIQUE INDEX IF NOT EXISTS drugstore_refunds_trigger_key_unique ON drugstore_refunds (trigger_key)`,
		`CREATE INDEX IF NOT EXISTS drugstore_refunds_order_idx ON drugstore_refunds (order_id)`,
		`CREATE INDEX IF NOT EXISTS drugstore_refunds_user_idx ON drugstore_refunds (user_id, created_at)`,
		`CREATE INDEX IF NOT EXISTS drugstore_refunds_status_idx ON drugstore_refunds (status, created_at)`,
		`DO $$ BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'drugstore_refunds_amount_positive') THEN
				ALTER TABLE drugstore_refunds ADD CONSTRAINT drugstore_refunds_amount_positive CHECK (amount_kobo > 0);
			END IF;
		END $$`,
	];
	for (const statement of statements) await sequelize.query(statement);
}

/**
 * Orders can now be refunded: two new payment statuses and a "refunded so far" column. Production does not auto-sync, so the
 * enum values and the column are added here. Adding an enum value never rewrites or locks the table, and IF NOT EXISTS makes it re-runnable.
 */
export async function ensureOrderRefundColumns(sequelize: Sequelize): Promise<void> {
	const queryInterface = sequelize.getQueryInterface();
	let columns;
	try {
		columns = await queryInterface.describeTable("drugstore_orders");
	} catch (error: any) {
		if (/does not exist|No description found/i.test(error?.message || "")) return;
		throw error;
	}
	if (!columns.refunded_amount) {
		await queryInterface.addColumn("drugstore_orders", "refunded_amount", { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 });
	}
	// Look the enum's real name up instead of assuming it, and never stop the server from starting over it: if this fails the
	// refund itself refuses loudly (it cannot save the new status), and every other part of the app keeps working.
	try {
		const [rows]: any = await sequelize.query(
			`SELECT data_type, udt_name FROM information_schema.columns WHERE table_name = 'drugstore_orders' AND column_name = 'payment_status' LIMIT 1`
		);
		const column = rows?.[0];
		if (column && column.data_type === "USER-DEFINED" && /^[a-zA-Z0-9_]+$/.test(column.udt_name)) {
			for (const value of ["refunded", "partially_refunded"]) {
				await sequelize.query(`ALTER TYPE "${column.udt_name}" ADD VALUE IF NOT EXISTS '${value}'`);
			}
		}
	} catch (error: any) {
		console.error("[Migration] Could not add the refund payment statuses to drugstore_orders.payment_status:", error?.message || error);
	}
}
