import { AllowNull, Column, DataType, Model, Table } from "sequelize-typescript";

export type AppointmentActor = "patient" | "doctor" | "system";

// Every change to an appointment is written here in the same transaction as the change. It is the history shown to support,
// and also the outbox for emails: a row with notifyTo set and notifiedAt empty still has to be sent.
@Table({ tableName: "appointment_events", timestamps: true, updatedAt: false })
export class AppointmentEvent extends Model<AppointmentEvent> {
	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare appointmentId: number;

	@AllowNull(false)
	@Column(DataType.STRING(40))
	declare type: string;

	@AllowNull(false)
	@Column(DataType.STRING(10))
	declare actorType: AppointmentActor;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare actorId: number | null;

	@AllowNull(true)
	@Column(DataType.JSONB)
	declare data: Record<string, any> | null;

	// "doctor" | "patient" | "both" | null (nobody to tell)
	@AllowNull(true)
	@Column(DataType.STRING(10))
	declare notifyTo: string | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare notifiedAt: Date | null;

	@AllowNull(false)
	@Column({ type: DataType.INTEGER, defaultValue: 0 })
	declare notifyAttempts: number;
}
