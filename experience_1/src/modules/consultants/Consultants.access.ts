import { Sequelize } from "sequelize-typescript";
import { User } from "../users/User.model";

/**
 * Whether a patient may see and book this doctor: an active doctor who finished onboarding and has switched a consultation rate on.
 * One cheap indexed lookup; replaced by the directory table once that exists (the answer must stay the same).
 */
export const isBookableDoctor = async (doctorId: number): Promise<boolean> => {
	if (!Number.isInteger(doctorId) || doctorId <= 0) return false;
	const sequelize = User.sequelize as Sequelize;
	const [rows]: any = await sequelize.query(
		`SELECT 1
		   FROM users u
		   JOIN doctor_profiles p ON p.user_id = u.id AND p.onboarding_completed = true
		   JOIN doctor_consultation_rates r ON r.doctor_id = u.id AND r.is_active = true
		  WHERE u.id = :doctorId AND u.user_type = 'doctor' AND u.is_active IS NOT FALSE
		  LIMIT 1`,
		{ replacements: { doctorId } }
	);
	return rows.length > 0;
};
