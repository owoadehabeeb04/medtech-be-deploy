import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

export type PaymentPurpose = "wallet_funding" | "order" | "appointment" | "health_package";
// pending   -> waiting for the customer / for Paga
// success   -> terminal: the money was applied exactly once (see appliedAs)
// expired   -> we gave up waiting; a payment that still arrives is credited to the wallet (late)
// cancelled -> the order was cancelled before payment; a payment that still arrives is credited to the wallet (late)
export type PaymentStatus = "pending" | "success" | "expired" | "cancelled";
export type PaymentAppliedAs = "wallet_credit" | "order_paid" | "appointment_paid" | "package_paid";

// One row per attempt to pay (a top-up, or one try at paying an order). It is saved BEFORE the payment link exists, so a payment
// can never happen that we have no record of. Unique reference and the other indexes are created by the startup migration.
@Table({
	tableName: "drugstore_payments",
	timestamps: true,
})
export class DrugstorePayment extends Model<DrugstorePayment> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	// EXP-WF-<20 hex> for a wallet top-up, EXP-OD-<20 hex> for an order payment
	@AllowNull(false)
	@Column(DataType.STRING(60))
	declare reference: string;

	@AllowNull(false)
	@Column(DataType.STRING(20))
	declare purpose: PaymentPurpose;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;

	@AllowNull(true)
	@Column(DataType.UUID)
	declare orderId: string | null;

	@AllowNull(false)
	@Column(DataType.STRING(20))
	declare provider: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare amountKobo: number;

	@AllowNull(false)
	@Default("pending")
	@Column(DataType.STRING(20))
	declare status: PaymentStatus;

	@AllowNull(true)
	@Column(DataType.STRING(20))
	declare appliedAs: PaymentAppliedAs | null;

	// true when the money arrived after we had expired or cancelled the payment
	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare late: boolean;

	@AllowNull(false)
	@Column(DataType.DATE)
	declare expiresAt: Date;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare settledAt: Date | null;

	// What Paga reported as paid (kobo), kept even when it did not match
	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare paidAmountKobo: number | null;

	@AllowNull(true)
	@Column(DataType.STRING(20))
	declare settledBy: string | null; // confirm | webhook | sweeper

	@AllowNull(true)
	@Column(DataType.JSONB)
	declare metadata: Record<string, unknown> | null;
}
