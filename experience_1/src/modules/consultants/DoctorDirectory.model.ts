import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

// A read model: one row per doctor holding everything the consultant list needs, so listing, sorting, searching and paging touch ONE
// table with its own indexes instead of joining users, profiles, rates, specialities, reviews and availability. It is rebuilt from those
// tables (DoctorDirectoryService.refresh) whenever they change, and fully every 15 minutes as a safety net. It is never the source of truth.
@Table({ tableName: "doctor_directory", timestamps: true })
export class DoctorDirectory extends Model<DoctorDirectory> {
	@PrimaryKey
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Default("")
	@Column(DataType.STRING)
	declare displayName: string;

	@AllowNull(true)
	@Column(DataType.STRING)
	declare profileImage: string | null;

	// e.g. "Dentist": the first speciality the doctor chose
	@AllowNull(true)
	@Column(DataType.STRING)
	declare specialityLabel: string | null;

	@AllowNull(false)
	@Default([])
	@Column(DataType.ARRAY(DataType.TEXT))
	declare consultationTypeKeys: string[];

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare rateKobo: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.DECIMAL(4, 2))
	declare ratingAvg: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare reviewCount: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare patientsCount: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare yearsOfExperience: number;

	// Earliest opening and latest closing over the weekly hours, minutes after midnight (null: no weekly hours yet)
	@AllowNull(true)
	@Column(DataType.SMALLINT)
	declare openMinute: number | null;

	@AllowNull(true)
	@Column(DataType.SMALLINT)
	declare closeMinute: number | null;

	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare isListed: boolean;
}
