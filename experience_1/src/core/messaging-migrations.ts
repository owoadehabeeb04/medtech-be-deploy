import { Sequelize } from "sequelize-typescript";

/**
 * Chat tables, constraints and indexes. Production does not auto-sync, so everything is created here. Every step can run again safely and a
 * failing step is logged without stopping the others.
 */
export async function ensureMessagingSchema(sequelize: Sequelize): Promise<void> {
	const { Conversation } = await import("../modules/messaging/Conversation.model");
	const { Message } = await import("../modules/messaging/Message.model");
	const { MessageAttachment } = await import("../modules/messaging/MessageAttachment.model");
	const { UserDeviceToken } = await import("../modules/messaging/UserDeviceToken.model");
	await Conversation.sync();
	await Message.sync();
	await MessageAttachment.sync();
	await UserDeviceToken.sync();

	const statements = [
		`CREATE EXTENSION IF NOT EXISTS pg_trgm`,
		// One thread per pair; a doctor cannot be their own patient
		`CREATE UNIQUE INDEX IF NOT EXISTS conversations_pair_unique ON conversations (doctor_id, patient_id)`,
		`DO $$ BEGIN ALTER TABLE conversations ADD CONSTRAINT conversations_not_self CHECK (doctor_id <> patient_id); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// Unread counts can never go negative, whatever order sends and reads arrive in
		`DO $$ BEGIN ALTER TABLE conversations ADD CONSTRAINT conversations_unread_non_negative CHECK (doctor_unread >= 0 AND patient_unread >= 0); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// The Messages list for each side, newest activity first
		`CREATE INDEX IF NOT EXISTS conversations_doctor_list_idx ON conversations (doctor_id, (coalesce(last_message_at, created_at)) DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS conversations_patient_list_idx ON conversations (patient_id, (coalesce(last_message_at, created_at)) DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS conversations_doctor_pinned_idx ON conversations (doctor_id) WHERE pinned_by_doctor`,
		`CREATE INDEX IF NOT EXISTS conversations_patient_pinned_idx ON conversations (patient_id) WHERE pinned_by_patient`,
		// A thread's history (newest first, keyset) and catch-up after a reconnect
		`DO $$ BEGIN ALTER TABLE messages ADD CONSTRAINT messages_conversation_fk FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		`CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages (conversation_id, id DESC)`,
		// The same send retried (poor network, a second tap) is stored once
		`CREATE UNIQUE INDEX IF NOT EXISTS messages_client_unique ON messages (conversation_id, sender_id, client_id) WHERE client_id IS NOT NULL`,
		`DO $$ BEGIN ALTER TABLE messages ADD CONSTRAINT messages_kind_valid CHECK (kind IN ('text','image','file','audio','system')); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		// System lines (no sender) are stored once per appointment event
		`CREATE UNIQUE INDEX IF NOT EXISTS messages_system_unique ON messages (conversation_id, client_id) WHERE sender_id IS NULL AND client_id IS NOT NULL`,
		// Searching what was said
		`CREATE INDEX IF NOT EXISTS messages_body_trgm ON messages USING gin (body gin_trgm_ops)`,
		`CREATE INDEX IF NOT EXISTS message_attachments_conversation_idx ON message_attachments (conversation_id, uploader_id)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS user_device_tokens_user_device_unique ON user_device_tokens (user_id, device_id)`,
		`CREATE INDEX IF NOT EXISTS user_device_tokens_user_active_idx ON user_device_tokens (user_id) WHERE is_active`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error) {
			console.error("[messaging-migrations]", (error as Error).message, "::", statement.slice(0, 90));
		}
	}
}
