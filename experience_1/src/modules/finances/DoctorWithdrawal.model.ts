import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table, Unique } from "sequelize-typescript";

export type WithdrawalStatus = "pending" | "success" | "failed";

/**
 * A request to pay a doctor's earnings into a bank account. The wallet is debited and this row is written together (reserve first), and only
 * then is Paga asked to send the money. total_kobo is what left the wallet (payout + Paga fee + VAT); a refund puts back exactly that.
 */
@Table({ tableName: "doctor_withdrawals", timestamps: true })
export class DoctorWithdrawal extends Model<DoctorWithdrawal> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@Unique(true)
	@AllowNull(false)
	@Column(DataType.STRING(50))
	declare reference: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.BIGINT)
	declare amountKobo: number | string;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare feeKobo: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare vatKobo: number;

	@AllowNull(false)
	@Column(DataType.BIGINT)
	declare totalKobo: number | string;

	@AllowNull(false)
	@Column(DataType.STRING(80))
	declare bankUuid: string;

	@AllowNull(false)
	@Column(DataType.STRING(120))
	declare bankName: string;

	@AllowNull(false)
	@Column(DataType.STRING(20))
	declare accountNumber: string;

	@AllowNull(false)
	@Column(DataType.STRING(160))
	declare accountName: string;

	@AllowNull(false)
	@Default("pending")
	@Column(DataType.STRING(10))
	declare status: WithdrawalStatus;

	@AllowNull(true)
	@Column(DataType.STRING(80))
	declare pagaTransactionId: string | null;

	@AllowNull(true)
	@Column(DataType.STRING(80))
	declare pagaSessionId: string | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare submitStartedAt: Date | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare settledAt: Date | null;

	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare walletRefunded: boolean;

	@AllowNull(true)
	@Column(DataType.TEXT)
	declare failureReason: string | null;

	// Paga's final fee when it differs from the quote, and anything that needs a person to look
	@AllowNull(true)
	@Column(DataType.JSONB)
	declare details: Record<string, any> | null;
}
