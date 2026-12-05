import { AllowNull, BelongsTo, Column, DataType, ForeignKey, Model, Table } from "sequelize-typescript";
import { User } from "../users/User.model";

// A weekly pattern: on this weekday (0 = Sunday ... 6 = Saturday, local to the doctor) the doctor is free from startMinute to endMinute
// (minutes after local midnight). A weekday can have several ranges (a lunch break is two rows). Ranges never overlap: the service checks.
@Table({ tableName: "doctor_availability_rules", timestamps: true })
export class DoctorAvailabilityRule extends Model<DoctorAvailabilityRule> {
	@ForeignKey(() => User)
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@BelongsTo(() => User)
	declare doctor: User;

	@AllowNull(false)
	@Column(DataType.SMALLINT)
	declare weekday: number;

	@AllowNull(false)
	@Column(DataType.SMALLINT)
	declare startMinute: number;

	@AllowNull(false)
	@Column(DataType.SMALLINT)
	declare endMinute: number;
}
