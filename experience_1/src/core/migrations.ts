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

	// Model.sync() only creates a table that is missing; it never alters or drops an existing one.
	for (const model of [DrugstorePayment, PaymentWebhookEvent, UnmatchedPayment, IdempotencyKey]) {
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
	];
	for (const statement of statements) await sequelize.query(statement);
}
