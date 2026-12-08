import {
	AfterCreate,
	AllowNull,
	BelongsTo,
	Column,
	DataType,
	Default,
	ForeignKey,
	Model,
	PrimaryKey,
	Table,
	Unique,
} from "sequelize-typescript";
import { DrugstoreWallet } from "./DrugstoreWallet.model";
import { PatientNotificationsService } from "../notifications/PatientNotifications.service";

@Table({
	tableName: "drugstore_wallet_transactions",
	timestamps: true,
	indexes: [{ fields: ["wallet_id"] }],
})
export class DrugstoreWalletTransaction extends Model<DrugstoreWalletTransaction> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@ForeignKey(() => DrugstoreWallet)
	@AllowNull(false)
	@Column(DataType.UUID)
	declare walletId: string;

	@BelongsTo(() => DrugstoreWallet)
	declare wallet: DrugstoreWallet;

	@AllowNull(false)
	@Column(DataType.ENUM("credit", "debit"))
	declare type: "credit" | "debit";

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare amount: number; // kobo, always positive

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare balanceAfter: number; // kobo

	@Unique(true)
	@AllowNull(false)
	@Column(DataType.STRING)
	declare reference: string;

	@AllowNull(true)
	@Column(DataType.STRING)
	declare description: string | null;

	@AllowNull(true)
	@Column(DataType.UUID)
	declare orderId: string | null;

	// Set when the transaction is a consultation fee or its refund
	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	// What the line was: topup | consultation_fee | consultation_refund | order_payment | order_refund | health_package | other. Older rows have none and are worked out when read.
	@AllowNull(true)
	@Column(DataType.STRING(30))
	declare kind: string | null;

	/**
	 * Every credit tells the patient in the same transaction (top-ups, and refunds that are not already described by an appointment event).
	 * Debits are the patient's own action and are not announced.
	 */
	@AfterCreate
	static async tellPatient(row: DrugstoreWalletTransaction, options: { transaction?: any }): Promise<void> {
		if (row.type !== "credit" || row.kind === "consultation_refund") return;
		await PatientNotificationsService.fromWalletCredit({ id: row.id, walletId: row.walletId, amount: Number(row.amount), kind: row.kind, appointmentId: (row as any).appointmentId ?? null }, options?.transaction);
	}
}
