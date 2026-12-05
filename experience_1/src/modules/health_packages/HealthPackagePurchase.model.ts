import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

// A patient buying one of a doctor's health packages. The price and title are copied here when the purchase starts, so a doctor editing
// the package later never changes what was bought or paid. Indexes (one paid purchase per person per package, etc.) come from the migration.
@Table({ tableName: "health_package_purchases", timestamps: true })
export class HealthPackagePurchase extends Model<HealthPackagePurchase> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	// Short public reference (RTU4T5) shown on the confirmation and quoted to support
	@AllowNull(false)
	@Column(DataType.STRING(8))
	declare code: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare packageId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare buyerId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.STRING)
	declare title: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare amountKobo: number;

	// awaiting_payment -> paid | cancelled
	@AllowNull(false)
	@Default("awaiting_payment")
	@Column(DataType.STRING(20))
	declare status: string;

	@AllowNull(true)
	@Column(DataType.UUID)
	declare paymentId: string | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare paidAt: Date | null;
}
