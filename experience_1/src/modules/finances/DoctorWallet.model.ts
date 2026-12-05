import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table, Unique } from "sequelize-typescript";

/**
 * What a doctor has earned and can withdraw. Kept apart from the spending wallet on purpose: only consultation earnings ever land here,
 * so money a doctor tops up by card can never be cashed out. A CHECK (created by the migration) keeps the balance from going below zero.
 */
@Table({ tableName: "doctor_wallets", timestamps: true })
export class DoctorWallet extends Model<DoctorWallet> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@Unique(true)
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.BIGINT)
	declare availableKobo: number | string;
}
