import { Sequelize } from "sequelize-typescript";

/**
 * Indexes for the lookups that run on EVERY authenticated request. Without them the session check and the user load scan whole tables, which
 * shows up as slow responses once the tables grow (and as pool starvation when many requests do it at once). Safe to run again; a failing step
 * is logged without stopping the others.
 */
export async function ensurePerformanceSchema(sequelize: Sequelize): Promise<void> {
	const statements = [
		// Session check: WHERE access_token = ? (long JWT text, equality only, so a hash index avoids btree row-size limits)
		`CREATE INDEX IF NOT EXISTS user_tokens_access_token_hash_idx ON user_tokens USING hash (access_token)`,
		`CREATE INDEX IF NOT EXISTS user_tokens_user_id_idx ON user_tokens (user_id)`,
		// User load joins these on user_id
		`CREATE INDEX IF NOT EXISTS user_profiles_user_id_idx ON user_profiles (user_id)`,
		`CREATE INDEX IF NOT EXISTS doctor_profiles_user_id_idx ON doctor_profiles (user_id)`,
	];
	for (const statement of statements) {
		try {
			await sequelize.query(statement);
		} catch (error) {
			console.error("[performance-migrations]", (error as Error).message, "::", statement.slice(0, 90));
		}
	}
}
