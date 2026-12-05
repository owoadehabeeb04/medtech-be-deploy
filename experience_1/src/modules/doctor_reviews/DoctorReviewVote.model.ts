import { AllowNull, Column, DataType, Model, Table } from "sequelize-typescript";

// "This review was helpful" (the thumbs-up with a count). One vote per person per review: the unique index is what enforces it.
@Table({ tableName: "doctor_review_votes", timestamps: true, updatedAt: false })
export class DoctorReviewVote extends Model<DoctorReviewVote> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare reviewId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;
}
