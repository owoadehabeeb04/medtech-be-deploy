import { AllowNull, Column, DataType, Default, Model, Table } from "sequelize-typescript";

export type EarningStatus = "pending" | "available" | "reversed";

/**
 * One row per consultation the doctor earned money from. The unique appointment_id is what makes "completed twice" or "the release job ran
 * twice" credit the wallet only once. pending = inside the hold period, available = credited to the wallet.
 */
@Table({ tableName: "doctor_earnings", timestamps: true })
export class DoctorEarning extends Model<DoctorEarning> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare appointmentId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare amountKobo: number;

	@AllowNull(false)
	@Default("pending")
	@Column(DataType.STRING(12))
	declare status: EarningStatus;

	// Why it was earned: the consultation was completed, or the patient cancelled too late to be refunded
	@AllowNull(false)
	@Default("completed")
	@Column(DataType.STRING(24))
	declare reason: string;

	@AllowNull(false)
	@Column(DataType.DATE)
	declare releaseAt: Date;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare releasedAt: Date | null;
}
