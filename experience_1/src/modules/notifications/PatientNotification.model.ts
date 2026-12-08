import { AllowNull, AutoIncrement, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

export type PatientNotificationType =
	| "payment_received"
	| "appointment_accepted"
	| "appointment_declined"
	| "appointment_cancelled"
	| "appointment_rescheduled"
	| "price_changed"
	| "payment_returned"
	| "consultation_started"
	| "consultation_completed"
	| "reminder_15"
	| "reminder_5"
	| "new_message"
	| "wallet_credit"
	| "refund_credit"
	| "order_placed"
	| "order_update";

/**
 * One line in a patient's notification list. Like the doctor list it is also the push queue: a row with push_status NULL still has to be pushed.
 * (user_id, dedupe_key) is unique, so an event that is processed twice still tells the patient once.
 */
@Table({ tableName: "patient_notifications", timestamps: true, updatedAt: false })
export class PatientNotification extends Model<PatientNotification> {
	@PrimaryKey
	@AutoIncrement
	@Column(DataType.BIGINT)
	declare id: number | string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare userId: number;

	@AllowNull(false)
	@Column(DataType.STRING(30))
	declare type: PatientNotificationType;

	@AllowNull(false)
	@Column(DataType.TEXT)
	declare title: string;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	@AllowNull(true)
	@Column(DataType.UUID)
	declare orderId: string | null;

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
