import { NextFunction, Request, Response } from "express";
import { AUTH_ROLE } from "../constants/constant";
import { ERR_USER } from "../constants/error-codes";
import { User } from "../modules/users/User.model";
import { normalizeRole } from "./role.middleware";

const FORBIDDEN_STATUS = 403;

const getDoctorNextStep = (user: User): string | null => {
	const profile = user.doctorProfile;
	if (!profile?.profileImage) return "doctor_profile_image";
	if (!profile?.addressLine1 || !profile?.city || !profile?.state) return "doctor_address";
	if (!user.educationalHistories?.length) return "doctor_education";
	if (!user.workHistories?.length) return "doctor_work_history";
	if (!user.userSpecialities?.filter((item) => item.isActive).length) return "doctor_specialties";
	return null;
};

export const requireDoctorOnboardingCompleted = async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { errorCode, user } = req.context;
		const currentRole = normalizeRole(user?.userType || user?.role);

		if (currentRole !== AUTH_ROLE.DOCTOR) {
			res.status(FORBIDDEN_STATUS).json({
				message: "Your account does not have access to this. Check that you are signed in as the right kind of user (doctor or patient).",
				errorCode: errorCode(ERR_USER, "0RC"),
				statusCode: FORBIDDEN_STATUS,
				errors: {},
			});
			return;
		}

		// The user was already loaded in full by verifyToken (account, doctor profile, histories, specialities), so no second load here
		const hydratedUser = user as unknown as User | undefined;
		if (!hydratedUser) {
			res.status(FORBIDDEN_STATUS).json({
				message: "We could not find your account. Please sign in again, or contact support if this keeps happening.",
				errorCode: errorCode(ERR_USER, "0DO"),
				statusCode: FORBIDDEN_STATUS,
				errors: {},
			});
			return;
		}

		const nextStep = getDoctorNextStep(hydratedUser);
		if (nextStep || !hydratedUser.doctorProfile?.onboardingCompleted) {
			res.status(FORBIDDEN_STATUS).json({
				message: `Doctor onboarding is incomplete. Next step: ${nextStep || "doctor_profile_image"}`,
				errorCode: errorCode(ERR_USER, "0DP"),
				statusCode: FORBIDDEN_STATUS,
				errors: {},
			});
			return;
		}

		return next();
	} catch (error) {
		console.error("requireDoctorOnboardingCompleted failed", error);
		return next(error);
	}
};
