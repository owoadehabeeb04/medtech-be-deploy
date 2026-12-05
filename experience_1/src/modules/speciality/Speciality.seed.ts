import { Speciality } from "./Speciality.model";
import { ConsultationType } from "../consultation_type/ConsultationType.model";
import { CONSULTATION_CATEGORIES } from "../consultants/ConsultationCategories";

const DEFAULT_SPECIALITIES: Array<{ name: string; key: string; isActive: boolean }> = [
	{ name: "cardiology", key: "cardiology", isActive: true },
	{ name: "dermatology", key: "dermatology", isActive: true },
	{ name: "endocrinology", key: "endocrinology", isActive: true },
	{ name: "family medicine", key: "family-medicine", isActive: true },
	{ name: "gastroenterology", key: "gastroenterology", isActive: true },
	{ name: "general practice", key: "general-practice", isActive: true },
	{ name: "gynecology", key: "gynecology", isActive: true },
	{ name: "neurology", key: "neurology", isActive: true },
	{ name: "orthopedics", key: "orthopedics", isActive: true },
	{ name: "pediatrics", key: "pediatrics", isActive: true },
];

export const ensureSpecialitySeedData = async (): Promise<void> => {
	const wanted = [...DEFAULT_SPECIALITIES, ...CONSULTATION_CATEGORIES.map((item) => ({ name: item.name, key: item.key, isActive: true }))];
	const existingSpecialities = await Speciality.findAll({ where: { key: wanted.map((item) => item.key) } });
	const existingKeys = new Set(existingSpecialities.map((item) => item.key));
	const missingSpecialities = wanted.filter((item) => !existingKeys.has(item.key));
	if (missingSpecialities.length > 0) await Speciality.bulkCreate(missingSpecialities);

	// A booking's consultation type is the same key as the speciality, and appointments point at consultation_types(key)
	const existingTypes = await ConsultationType.findAll({ where: { key: CONSULTATION_CATEGORIES.map((item) => item.key) } });
	const typeKeys = new Set(existingTypes.map((item) => item.key));
	const missingTypes = CONSULTATION_CATEGORIES.filter((item) => !typeKeys.has(item.key));
	if (missingTypes.length > 0) await ConsultationType.bulkCreate(missingTypes.map((item) => ({ name: item.name, key: item.key, isActive: true })));
};
