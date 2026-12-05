import { Sequelize } from "sequelize-typescript";
import { User } from "../users/User.model";
import { LEGACY_SPECIALITY_TO_CATEGORY } from "./ConsultationCategories";

const db = (): Sequelize => User.sequelize as Sequelize;

// "old speciality key" -> "category key" as a SQL VALUES list (the keys are constants in our own code, never user input)
const legacyValues = Object.entries(LEGACY_SPECIALITY_TO_CATEGORY)
	.map(([from, to]) => `('${from}','${to}')`)
	.join(",");

const REFRESH_SQL = (onlyIds: boolean) => `
INSERT INTO doctor_directory
	(doctor_id, display_name, profile_image, speciality_label, consultation_type_keys, rate_kobo, rating_avg, review_count,
	 patients_count, years_of_experience, open_minute, close_minute, is_listed, created_at, updated_at)
SELECT
	u.id,
	trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')),
	coalesce(nullif(p.profile_image, ''), nullif(u.profile_picture, '')),
	(SELECT initcap(s.name) FROM user_specialities us JOIN specialities s ON s.id = us.speciality_id
	  WHERE us.user_id = u.id AND us.is_active IS NOT FALSE ORDER BY s.name LIMIT 1),
	coalesce((SELECT array_agg(DISTINCT coalesce(m.category, s.key)) FROM user_specialities us
	            JOIN specialities s ON s.id = us.speciality_id
	            LEFT JOIN (VALUES ${legacyValues || "('', '')"}) AS m(legacy, category) ON m.legacy = s.key
	           WHERE us.user_id = u.id AND us.is_active IS NOT FALSE AND s.is_active IS NOT FALSE), '{}'::text[]),
	coalesce(r.amount_kobo, 0),
	coalesce(st.average_rating, 0),
	coalesce(st.total_reviews, 0),
	(SELECT count(DISTINCT (a.appointment_booked_by, lower(a.patient_name))) FROM appointments a WHERE a.medic_id = u.id AND a.status = 'completed'),
	coalesce(p.years_of_experience, 0),
	(SELECT min(start_minute) FROM doctor_availability_rules ar WHERE ar.doctor_id = u.id),
	(SELECT max(end_minute) FROM doctor_availability_rules ar WHERE ar.doctor_id = u.id),
	(u.is_active IS NOT FALSE AND coalesce(p.onboarding_completed, false) AND r.id IS NOT NULL
	  AND EXISTS (SELECT 1 FROM doctor_availability_rules ar WHERE ar.doctor_id = u.id)),
	now(), now()
FROM users u
LEFT JOIN doctor_profiles p ON p.user_id = u.id
LEFT JOIN doctor_consultation_rates r ON r.doctor_id = u.id AND r.is_active = true
LEFT JOIN doctor_review_stats st ON st.doctor_id = u.id
WHERE u.user_type = 'doctor' ${onlyIds ? "AND u.id = ANY(ARRAY[:ids]::int[])" : ""}
ON CONFLICT (doctor_id) DO UPDATE SET
	display_name = EXCLUDED.display_name,
	profile_image = EXCLUDED.profile_image,
	speciality_label = EXCLUDED.speciality_label,
	consultation_type_keys = EXCLUDED.consultation_type_keys,
	rate_kobo = EXCLUDED.rate_kobo,
	rating_avg = EXCLUDED.rating_avg,
	review_count = EXCLUDED.review_count,
	patients_count = EXCLUDED.patients_count,
	years_of_experience = EXCLUDED.years_of_experience,
	open_minute = EXCLUDED.open_minute,
	close_minute = EXCLUDED.close_minute,
	is_listed = EXCLUDED.is_listed,
	updated_at = now()`;

export class DoctorDirectoryService {
	/** Rebuild the rows of these doctors from the source tables. Idempotent: running it twice gives the same row. */
	static async refresh(doctorIds: number[]): Promise<void> {
		const ids = [...new Set(doctorIds.filter((id) => Number.isInteger(id) && id > 0))];
		if (!ids.length) return;
		await db().query(REFRESH_SQL(true), { replacements: { ids } });
	}

	/**
	 * Called after a change that affects what the list shows. The change has already been saved, so a failure here must never turn it
	 * into an error for the user: it is logged and the 15 minute rebuild fixes the row.
	 */
	static refreshSafe(doctorId: number): void {
		this.refresh([doctorId]).catch((error) => console.error(`[Directory] refresh of doctor ${doctorId} failed:`, (error as Error).message));
	}

	/** Every doctor, one statement. Used at start and by the 15 minute job. */
	static async refreshAll(): Promise<number> {
		const [, meta]: any = await db().query(REFRESH_SQL(false));
		return Number(meta?.rowCount ?? 0);
	}
}
