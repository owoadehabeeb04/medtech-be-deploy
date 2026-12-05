import { getRedisClient } from "../../utils/redisInit";

const TTL_MS = 75_000;
const key = (userId: number) => `chat:presence:${userId}`;

/** In-memory copy for this server; also the fallback when Redis is down. userId -> socketId -> { foreground, expiresAt } */
const local = new Map<number, Map<string, { fg: boolean; expiresAt: number }>>();

const remember = (userId: number, socketId: string, fg: boolean) => {
	const sockets = local.get(userId) || new Map();
	sockets.set(socketId, { fg, expiresAt: Date.now() + TTL_MS });
	local.set(userId, sockets);
};

/**
 * Who is looking at the app right now, across all servers. Each connection reports "foreground" or "background" and keeps saying so (a
 * heartbeat); a connection that goes quiet stops counting after 75 seconds, so a phone that lost signal is treated as away.
 */
export class PresenceService {
	static async set(userId: number, socketId: string, foreground: boolean): Promise<void> {
		remember(userId, socketId, foreground);
		const redis = getRedisClient();
		if (!redis) return;
		try {
			await redis.hSet(key(userId), socketId, `${foreground ? 1 : 0}:${Date.now() + TTL_MS}`);
			await redis.expire(key(userId), 180);
		} catch (error) {
			console.error("[Presence] redis write failed:", (error as Error).message);
		}
	}

	static async remove(userId: number, socketId: string): Promise<void> {
		const sockets = local.get(userId);
		sockets?.delete(socketId);
		if (sockets && sockets.size === 0) local.delete(userId);
		const redis = getRedisClient();
		if (!redis) return;
		try {
			await redis.hDel(key(userId), socketId);
		} catch (error) {
			console.error("[Presence] redis delete failed:", (error as Error).message);
		}
	}

	/** True when at least one of the person's connections, on any server, is in the foreground and still alive. */
	static async isForeground(userId: number): Promise<boolean> {
		const now = Date.now();
		const redis = getRedisClient();
		if (redis) {
			try {
				const all = await redis.hGetAll(key(userId));
				const stale: string[] = [];
				let foreground = false;
				for (const [socketId, value] of Object.entries(all)) {
					const [fg, expiresAt] = value.split(":");
					if (Number(expiresAt) <= now) stale.push(socketId);
					else if (fg === "1") foreground = true;
				}
				if (stale.length > 0) void redis.hDel(key(userId), stale).catch((): void => undefined);
				return foreground;
			} catch (error) {
				console.error("[Presence] redis read failed, using this server's view:", (error as Error).message);
			}
		}
		return [...(local.get(userId)?.values() || [])].some((s) => s.fg && s.expiresAt > now);
	}

	/** For tests: forget everything on this server. */
	static resetLocal(): void {
		local.clear();
	}
}
