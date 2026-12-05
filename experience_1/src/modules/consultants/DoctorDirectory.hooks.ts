import { ApiResponse } from "../../utils/common.dto";
import { DoctorProfileService } from "../doctor_profile/DoctorProfile.service";
import { DoctorRatesService } from "../doctor_rates/DoctorRates.service";
import { DoctorReviewService } from "../doctor_reviews/DoctorReview.service";
import { DoctorDirectoryService } from "./DoctorDirectory.service";

let installed = false;

/**
 * Keeps the consultant list in step with the doctor's own settings: after any of these calls succeeds, that doctor's directory row is
 * rebuilt. It wraps the calls instead of editing them, so the original services stay as they are, and a failure to refresh never
 * changes what the caller gets back (the 15 minute rebuild repairs the row).
 */
export const installDirectoryHooks = (): void => {
	if (installed) return;
	installed = true;

	const wrap = (target: any, method: string, doctorIdOf: (args: any[], result: ApiResponse) => number | null) => {
		const original = target[method];
		if (typeof original !== "function") throw new Error(`Directory hook: ${method} not found`);
		target[method] = async function (...args: any[]) {
			const result: ApiResponse = await original.apply(this, args);
			if (result?.status) {
				const doctorId = doctorIdOf(args, result);
				if (doctorId) DoctorDirectoryService.refreshSafe(doctorId);
			}
			return result;
		};
	};

	const firstArg = (args: any[]) => Number(args[0]) || null;
	wrap(DoctorRatesService, "upsertConsultationRate", firstArg);
	for (const method of ["updateAccount", "upsertBasic", "updateImage", "updateAddress", "replaceSpecialties", "completeOnboarding"]) wrap(DoctorProfileService, method, firstArg);
	wrap(DoctorReviewService, "createReview", (_args, result) => Number(result.data?.review?.doctorId) || null);
};
