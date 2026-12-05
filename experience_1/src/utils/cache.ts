import { applicationConfig } from "../config";
import { redisGet, redisReady, redisSet } from "./redisInit";

const prefix = () => `${applicationConfig.jobs?.prefix || "medtech"}:exp:cache:`;

/**
 * Remember the answer of an expensive, shareable read for a short time. Redis being down, slow or empty is never an error: the answer is
 * simply computed again. Only use it for data that is the same for everyone and may be a minute old.
 */
export const cached = async <T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> => {
	const fullKey = prefix() + key;
	if (redisReady) {
		try {
			const hit = await redisGet(fullKey);
			if (hit) return JSON.parse(hit as string) as T;
		} catch (_) {
			/* fall through to the database */
		}
	}
	const value = await compute();
	if (redisReady) {
		try {
			await redisSet(fullKey, JSON.stringify(value), ttlSeconds);
		} catch (_) {
			/* not cached this time */
		}
	}
	return value;
};
