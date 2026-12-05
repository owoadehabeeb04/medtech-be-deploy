// The categories the app shows (Figma "Consultants" screen), in display order. They are specialities AND consultation types with the same key.
export const CONSULTATION_CATEGORIES: Array<{ key: string; name: string }> = [
	{ key: "general-consultation", name: "General Consultation" },
	{ key: "eye-care", name: "Eye Care" },
	{ key: "dental", name: "Dental" },
	{ key: "ent", name: "E.N.T (Ear, Nose & Throat)" },
	{ key: "massage-therapy-chiropractic", name: "Massage Therapy & Chiropractic" },
	{ key: "skincare-dermacare", name: "Skincare & Dermacare" },
	{ key: "feminine-care-gynecology", name: "Feminine Care, Gynecology" },
	{ key: "mens-health", name: "Men's Health" },
	{ key: "dieting-nutrition", name: "Dieting & Nutrition" },
	{ key: "yoga", name: "Yoga" },
	{ key: "aerobics-fitness", name: "Aerobics & Fitness" },
	{ key: "mental-health", name: "Professional Mental Health services" },
	{ key: "veterinary-pet-services", name: "Veterinary /Pet Services" },
];

// Specialities that existed before the categories above, and the category a doctor who chose them is listed under
export const LEGACY_SPECIALITY_TO_CATEGORY: Record<string, string> = {
	"general-practice": "general-consultation",
	"family-medicine": "general-consultation",
	dermatology: "skincare-dermacare",
	gynecology: "feminine-care-gynecology",
};
