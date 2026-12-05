import { AllowNull, Column, DataType, Default, Model, Table } from "sequelize-typescript";

/** A patient's phone, for chat pushes (doctors' phones live in doctor_device_tokens). */
@Table({ tableName: "user_device_tokens", timestamps: true })
export class UserDeviceToken extends Model<UserDeviceToken> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;

	@AllowNull(false)
	@Column(DataType.STRING(200))
	declare deviceId: string;

	@AllowNull(false)
	@Column(DataType.TEXT)
	declare deviceToken: string;

	@AllowNull(false)
	@Column(DataType.ENUM("ios", "android"))
	declare platform: "ios" | "android";

	@AllowNull(false)
	@Default(true)
	@Column(DataType.BOOLEAN)
	declare isActive: boolean;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare lastSeenAt: Date | null;
}
