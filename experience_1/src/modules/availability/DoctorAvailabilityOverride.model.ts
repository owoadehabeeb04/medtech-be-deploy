import { AllowNull, BelongsTo, Column, DataType, Default, ForeignKey, Model, Table } from "sequelize-typescript";
import { User } from "../users/User.model";

// One calendar day (local to the doctor) that differs from the weekly pattern. closed = no slots at all that day, otherwise
// slotMinutes lists the start of every open slot (minutes after local midnight) and REPLACES the weekly pattern for that day.
@Table({ tableName: "doctor_availability_overrides", timestamps: true })
export class DoctorAvailabilityOverride extends Model<DoctorAvailabilityOverride> {
	@ForeignKey(() => User)
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@BelongsTo(() => User)
	declare doctor: User;

	@AllowNull(false)
	@Column(DataType.DATEONLY)
	declare localDate: string;

	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare closed: boolean;

	@AllowNull(false)
	@Default([])
	@Column(DataType.ARRAY(DataType.INTEGER))
	declare slotMinutes: number[];
}
