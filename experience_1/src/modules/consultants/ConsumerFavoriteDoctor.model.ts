import { AllowNull, Column, DataType, Model, Table } from "sequelize-typescript";

@Table({ tableName: "consumer_favorite_doctors", timestamps: true, updatedAt: false })
export class ConsumerFavoriteDoctor extends Model<ConsumerFavoriteDoctor> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;
}
