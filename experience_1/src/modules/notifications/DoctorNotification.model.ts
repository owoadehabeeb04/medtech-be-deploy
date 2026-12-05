import { AllowNull, AutoIncrement, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

export type DoctorNotificationType =
	| "new_request"
	| "request_accepted"
	| "request_expired"
	| "patient_cancelled"
	| "patient_rescheduled"
	| "new_review"
	| "reminder_15"
	| "reminder_5"
	| "withdrawal_success"
	| "withdrawal_failed"
	| "new_message";

/**
 * One line in a doctor's notification list. It is also the queue for push: a row with push_status NULL still has to be pushed.
 * (doctor_id, dedupe_key) is unique, so an event that is processed twice still tells the doctor once.
 */
@Table({ tableName: "doctor_notifications", timestamps: true, updatedAt: false })
export class DoctorNotification extends Model<DoctorNotification> {
	@PrimaryKey
	@AutoIncrement
	@Column(DataType.BIGINT)
	declare id: number | string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.STRING(30))
	declare type: DoctorNotificationType;

	@AllowNull(false)
	@Column(DataType.TEXT)
	declare title: string;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	@AllowNull(true)
	@Column(DataType.STRING(120))
	declare actorName: string | null;

	@AllowNull(true)
	@Column(DataType.TEXT)
	declare actorImage: string | null;

	@AllowNull(true)
	@Column(DataType.JSONB)
	declare data: Record<string, any> | null;

	@AllowNull(false)
	@Column(DataType.STRING(120))
	declare dedupeKey: string;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare readAt: Date | null;

	// NULL = still to push; sent | skipped_disabled | skipped_no_device | skipped_unconfigured | failed
	@AllowNull(true)
	@Column(DataType.STRING(24))
	declare pushStatus: string | null;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare pushAttempts: number;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare pushedAt: Date | null;
}
