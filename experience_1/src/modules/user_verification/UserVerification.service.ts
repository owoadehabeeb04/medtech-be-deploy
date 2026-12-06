import * as bcrypt from "bcryptjs";
import { applicationConfig } from "../../config";
import { OTP_PURPOSE } from "../../constants/constant";
import { getRedisClient } from "../../utils/redisInit";
import { CreateOTPDTO } from "./UserVerification.dto";
import { UserVerification } from "./UserVerification.model";

const { otpExpiration } = applicationConfig;

/** How long a finished or superseded session stays readable, so the app can say "already used" instead of "not found". */
const KEEP_SECONDS = 60 * 60;

const sessionKey = (sessionId: string) => `OTP_SESSION_${sessionId}`;
const activeKey = (email: string | undefined, purpose: string) => `OTP_ACTIVE_${purpose}_${String(email || "").toLowerCase()}`;

type SessionData = {
	otp: string | null;
	sessionId: string;
	phoneNumber?: string;
	email: string;
	userType?: string;
	purpose: OTP_PURPOSE;
	payload?: Record<string, any>;
	validated: boolean;
	path?: string;
	isActive: boolean;
	expiresAt: Date;
};

/** What the auth code reads from an OTP session. Both the Redis record and the database row fit this. */
export interface VerificationSession {
	otp: string | null;
	sessionId: string;
	phoneNumber?: string;
	email: string;
	userType?: string;
	purpose: OTP_PURPOSE;
	payload?: Record<string, any>;
	validated: boolean;
	path?: string;
	isActive: boolean;
	expiresAt: Date;
	save(): Promise<unknown>;
}

async function writeSession(data: SessionData): Promise<void> {
	const redis = getRedisClient();
	if (!redis) throw new Error("Redis is not ready");
	await redis.setEx(sessionKey(data.sessionId), KEEP_SECONDS, JSON.stringify({ ...data, expiresAt: data.expiresAt.toISOString() }));
}

function hydrate(raw: string): VerificationSession {
	const data = JSON.parse(raw);
	const session: SessionData = { ...data, expiresAt: new Date(data.expiresAt) };
	return Object.defineProperty(session, "save", {
		enumerable: false,
		value: async () => writeSession(session),
	}) as VerificationSession;
}

async function readRedis(sessionId: string): Promise<VerificationSession | null> {
	const redis = getRedisClient();
	if (!redis) return null;
	try {
		const raw = await redis.get(sessionKey(sessionId));
		return raw ? hydrate(raw) : null;
	} catch (error) {
		console.warn("[OTP] Redis read failed, using the database.", (error as Error)?.message);
		return null;
	}
}

/**
 * OTP sessions live in Redis with a time limit, so the database is not hit on every sign-up step.
 * If Redis is down, the same calls fall back to the user_verifications table.
 */
export class UserVerificationService {
	static async setSession(data: CreateOTPDTO): Promise<VerificationSession> {
		const redis = getRedisClient();
		if (!redis) return UserVerification.setSession(data, otpExpiration);

		const purpose = data.purpose || OTP_PURPOSE.EMAIL_VERIFICATION;
		try {
			const previousId = await redis.get(activeKey(data.email, purpose));
			if (previousId && previousId !== data.sessionId) {
				const previous = await readRedis(previousId);
				if (previous) {
					previous.isActive = false;
					await previous.save();
				}
			}
			const record: SessionData = {
				otp: data.otp ? await bcrypt.hash(data.otp, applicationConfig.bcryptSaltRound) : null,
				sessionId: data.sessionId,
				phoneNumber: data.phoneNumber,
				email: data.email as string,
				userType: data.userType,
				purpose,
				payload: data.payload,
				validated: false,
				path: data.path,
				isActive: true,
				expiresAt: new Date(Date.now() + otpExpiration * 60 * 1000),
			};
			await writeSession(record);
			await redis.setEx(activeKey(data.email, purpose), KEEP_SECONDS, data.sessionId);
			return (await readRedis(data.sessionId)) as VerificationSession;
		} catch (error) {
			console.warn("[OTP] Redis write failed, using the database.", (error as Error)?.message);
			return UserVerification.setSession(data, otpExpiration);
		}
	}

	static async findBySessionId(sessionId: string): Promise<VerificationSession | null> {
		return (await readRedis(sessionId)) || UserVerification.findBySessionId(sessionId);
	}

	static async getSession(sessionId: string): Promise<VerificationSession | null> {
		const session = await readRedis(sessionId);
		if (session) return session.isActive ? session : null;
		return UserVerification.getSession(sessionId);
	}

	static async delSession(sessionId: string): Promise<void> {
		const session = await readRedis(sessionId);
		if (session) {
			if (session.isActive) {
				session.isActive = false;
				await session.save();
			}
			return;
		}
		await UserVerification.delSession(sessionId);
	}

	static async validateOTP(sessionId: string, otp: string): Promise<boolean> {
		const session = await readRedis(sessionId);
		if (!session) return UserVerification.validateOTP(sessionId, otp);
		if (!session.isActive || session.validated || !session.otp) return false;

		if (session.expiresAt.getTime() < Date.now()) {
			session.isActive = false;
			await session.save();
			return false;
		}
		if (!(await bcrypt.compare(otp, session.otp))) return false;

		session.validated = true;
		session.otp = null;
		await session.save();
		return true;
	}

	static async updateSession(
		sessionId: string,
		data: Partial<CreateOTPDTO> & { validated?: boolean; expiresAt?: Date; isActive?: boolean }
	): Promise<VerificationSession | null> {
		const session = await readRedis(sessionId);
		if (!session || !session.isActive) {
			return (await UserVerification.updateSession(sessionId, data)) as VerificationSession | null;
		}
		const { otp, ...rest } = data;
		Object.assign(session, rest);
		if (otp) session.otp = await bcrypt.hash(otp, applicationConfig.bcryptSaltRound);
		await session.save();
		return session;
	}
}
