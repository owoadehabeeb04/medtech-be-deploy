import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

export type RefundReason =
	| "sync_failed"
	| "merchant_cancelled"
	| "customer_cancelled"
	| "out_of_stock_item"
	| "dispute"
	| "duplicate_payment"
	| "goodwill"
	| "chargeback"
	// consultations
	| "appointment_cancelled_by_patient"
	| "appointment_declined"
	| "appointment_cancelled_by_doctor"
	| "appointment_not_answered"
	| "appointment_slot_unavailable";
export type RefundDestination = "wallet" | "original_method";
// completed        -> the money has been returned (a wallet refund is completed in the same moment it is created)
// pending_external -> a person must send the money back outside the app (card/bank) and record the reference
// failed / cancelled -> kept for the record, never counted as returned
export type RefundStatus = "completed" | "pending_external" | "failed" | "cancelled";
export type RefundActor = "system" | "merchant" | "admin" | "customer" | "doctor";

// One row per refund. Never deleted. The unique trigger_key means the same cause can only ever refund once.
@Table({
	tableName: "drugstore_refunds",
	timestamps: true,
})
export class DrugstoreRefund extends Model<DrugstoreRefund> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	// A refund belongs to exactly one thing: an order OR an appointment (the database checks this)
	@AllowNull(true)
	@Column(DataType.UUID)
	declare orderId: string | null;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	// The Paga/wallet payment this refund returns money from (null for a goodwill credit with no payment)
	@AllowNull(true)
	@Column(DataType.UUID)
	declare paymentId: string | null;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare amountKobo: number;

	@AllowNull(false)
	@Default("NGN")
	@Column(DataType.STRING(3))
	declare currency: string;

	@AllowNull(false)
	@Column(DataType.STRING(60))
	declare reasonCode: RefundReason;

	@AllowNull(true)
	@Column(DataType.TEXT)
	declare reasonNote: string | null;

	@AllowNull(false)
	@Default("wallet")
	@Column(DataType.STRING(20))
	declare destination: RefundDestination;

	@AllowNull(false)
	@Column(DataType.STRING(20))
	declare status: RefundStatus;

	// Unique: e.g. "order:<id>:sync_failed". The same cause arriving twice finds this row instead of refunding again.
	@AllowNull(false)
	@Column(DataType.STRING(120))
	declare triggerKey: string;

	// The wallet credit this refund created (RF-…), or the bank/Paga reference when a person refunded outside the app
	@AllowNull(true)
	@Column(DataType.STRING(120))
	declare walletReference: string | null;

	@AllowNull(true)
	@Column(DataType.STRING(120))
	declare externalReference: string | null;

	@AllowNull(false)
	@Column(DataType.STRING(20))
	declare actorType: RefundActor;

	@AllowNull(true)
	@Column(DataType.STRING(80))
	declare actorId: string | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare completedAt: Date | null;

	@AllowNull(true)
	@Column(DataType.JSONB)
	declare metadata: Record<string, unknown> | null;
}
