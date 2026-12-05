import { AllowNull, AutoIncrement, Column, DataType, Model, PrimaryKey, Table } from "sequelize-typescript";

export type MessageKind = "text" | "image" | "file" | "audio" | "system";

/** One chat line. client_id is chosen by the sender's app; the same (conversation, sender, client_id) is only ever stored once. */
@Table({ tableName: "messages", timestamps: true, updatedAt: false })
export class Message extends Model<Message> {
	@PrimaryKey
	@AutoIncrement
	@Column(DataType.BIGINT)
	declare id: number | string;

	@AllowNull(false)
	@Column(DataType.UUID)
	declare conversationId: string;

	// null for system lines ("consultation started / ended")
	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare senderId: number | null;

	@AllowNull(false)
	@Column(DataType.STRING(10))
	declare kind: MessageKind;

	@AllowNull(true)
	@Column(DataType.TEXT)
	declare body: string | null;

	// { url, name, mime, size, durationSec } for image / file / audio, { event, appointmentId } for system lines
	@AllowNull(true)
	@Column(DataType.JSONB)
	declare meta: Record<string, any> | null;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare appointmentId: number | null;

	@AllowNull(true)
	@Column(DataType.STRING(64))
	declare clientId: string | null;
}
