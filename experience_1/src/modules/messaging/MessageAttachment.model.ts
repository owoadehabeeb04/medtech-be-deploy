import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

/**
 * A file uploaded for a chat but not sent yet. The app sends the attachment's id, never its own idea of the URL, type or size, so a message
 * can only carry a file this server accepted and stored for that sender and conversation.
 */
@Table({ tableName: "message_attachments", timestamps: true, updatedAt: false })
export class MessageAttachment extends Model<MessageAttachment> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@AllowNull(false)
	@Column(DataType.UUID)
	declare conversationId: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare uploaderId: number;

	@AllowNull(false)
	@Column(DataType.STRING(10))
	declare kind: "image" | "file" | "audio";

	@AllowNull(false)
	@Column(DataType.TEXT)
	declare storageKey: string;

	@AllowNull(false)
	@Column(DataType.TEXT)
	declare url: string;

	@AllowNull(false)
	@Column(DataType.STRING(200))
	declare fileName: string;

	@AllowNull(false)
	@Column(DataType.STRING(100))
	declare mime: string;

	@AllowNull(false)
	@Column(DataType.INTEGER)
	declare size: number;

	@AllowNull(true)
	@Column(DataType.INTEGER)
	declare durationSec: number | null;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare usedAt: Date | null;
}
