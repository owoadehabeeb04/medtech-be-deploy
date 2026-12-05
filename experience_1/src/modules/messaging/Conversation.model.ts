import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

/**
 * One thread per doctor and patient. Read receipts are the two "last read" message ids; the unread counters are kept in step with them
 * by the messaging service (never below zero: the database refuses a negative number).
 */
@Table({ tableName: "conversations", timestamps: true })
export class Conversation extends Model<Conversation> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare doctorId: number;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare patientId: number;

	@AllowNull(true)
	@Column(DataType.BIGINT)
	declare lastMessageId: number | string | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare lastMessageAt: Date | null;

	@AllowNull(true)
	@Column(DataType.STRING(200))
	declare lastMessagePreview: string | null;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare lastMessageSenderId: number | null;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare doctorUnread: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare patientUnread: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.BIGINT)
	declare doctorLastReadId: number | string;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.BIGINT)
	declare patientLastReadId: number | string;

	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare pinnedByDoctor: boolean;

	@AllowNull(false)
	@Default(false)
	@Column(DataType.BOOLEAN)
	declare pinnedByPatient: boolean;
}
