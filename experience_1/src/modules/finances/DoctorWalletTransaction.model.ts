import { AllowNull, Column, DataType, Model, Table, Unique } from "sequelize-typescript";

export type DoctorLedgerKind = "earning" | "withdrawal" | "withdrawal_fee" | "withdrawal_refund";

// The doctor's ledger: every change to doctor_wallets has exactly one row here, written in the same transaction.
@Table({ tableName: "doctor_wallet_transactions", timestamps: true, updatedAt: false })
export class DoctorWalletTransaction extends Model<DoctorWalletTransaction> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.STRING(8))
	declare type: "credit" | "debit";

	@AllowNull(false)
	@Column(DataType.STRING(24))
	declare kind: DoctorLedgerKind;

	// always positive
	@AllowNull(false)
	@Column(DataType.BIGINT)
	declare amountKobo: number | string;

	@AllowNull(false)
	@Column(DataType.BIGINT)
	declare balanceAfterKobo: number | string;

	@Unique(true)
	@AllowNull(false)
	@Column(DataType.STRING(80))
	declare reference: string;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	@AllowNull(true)
	@Column(DataType.UUID)
	declare withdrawalId: string | null;

	@AllowNull(true)
	@Column(DataType.STRING(200))
	declare description: string | null;
}
