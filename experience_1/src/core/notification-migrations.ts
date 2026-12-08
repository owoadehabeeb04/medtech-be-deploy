import { Sequelize } from "sequelize-typescript";

/**
 * Doctor notifications, and the indexes the dashboard and analytics read. Production does not auto-sync, so everything is created here.
 * Every step can run again safely; a failing step is logged without stopping the others.
 */
export async function ensureNotificationSchema(sequelize: Sequelize): Promise<void> {
	const { DoctorNotification } = await import("../modules/notifications/DoctorNotification.model");
	await DoctorNotification.sync();
	const { PatientNotification } = await import("../modules/notifications/PatientNotification.model");
	await PatientNotification.sync();

	const statements = [
		// Told once per event, whatever retries happen
		`CREATE UNIQUE INDEX IF NOT EXISTS doctor_notifications_dedupe_unique ON doctor_notifications (doctor_id, dedupe_key)`,
		// The list (newest first, keyset) and the bell's unread count
		`CREATE INDEX IF NOT EXISTS doctor_notifications_list_idx ON doctor_notifications (doctor_id, created_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS doctor_notifications_unread_idx ON doctor_notifications (doctor_id) WHERE read_at IS NULL`,
		// The push job: only rows that still need pushing
		`CREATE INDEX IF NOT EXISTS doctor_notifications_push_idx ON doctor_notifications (id) WHERE push_status IS NULL`,
		// Patient notifications: same shape as the doctor ones
		`CREATE UNIQUE INDEX IF NOT EXISTS patient_notifications_dedupe_unique ON patient_notifications (user_id, dedupe_key)`,
		`CREATE INDEX IF NOT EXISTS patient_notifications_list_idx ON patient_notifications (user_id, created_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS patient_notifications_unread_idx ON patient_notifications (user_id) WHERE read_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS patient_notifications_push_idx ON patient_notifications (id) WHERE push_status IS NULL`,
		`CREATE TABLE IF NOT EXISTS patient_notification_settings (user_id integer PRIMARY KEY, push_enabled boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now())`,
		// Dashboard and analytics
		`CREATE INDEX IF NOT EXISTS doctor_earnings_doctor_created_idx ON doctor_earnings (doctor_id, created_at) WHERE status <> 'reversed'`,
		`CREATE INDEX IF NOT EXISTS appointments_doctor_completed_idx ON appointments (medic_id, completed_at) WHERE status = 'completed'`,
		// Home search by patient name
		`CREATE INDEX IF NOT EXISTS appointments_patient_name_trgm ON appointments USING gin (patient_name gin_trgm_ops)`,
		// The 15 and 5 minute reminders look for confirmed consultations that are about to start
		`CREATE INDEX IF NOT EXISTS appointments_confirmed_start_idx ON appointments (schedule_date) WHERE status = 'confirmed'`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error) {
			console.error("[notification-migrations]", (error as Error).message, "::", statement.slice(0, 90));
		}
	}
}
