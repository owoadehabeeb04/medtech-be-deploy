import type { Server as HttpServer } from "node:http";
import jwt from "jsonwebtoken";
import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { applicationConfig } from "../../config";
import { AUTH_ROLE } from "../../constants/constant";
import { normalizeAuthRole } from "../../utils/auth-role";
import { getRedisClient } from "../../utils/redisInit";
import { UserToken } from "../user_token/UserToken.model";
import { User } from "../users/User.model";
import { asChatResponse } from "./ChatError";
import { MessagingService } from "./Messaging.service";
import { PresenceService } from "./Presence.service";
import { setRealtimePublisher } from "./Realtime";

const MAX_SOCKETS_PER_USER = 5;
const RATE_LIMIT = { count: 30, windowMs: 10_000 };
const TYPING_AUTO_CLEAR_MS = 5_000;

interface ChatSocketData {
	userId: number;
	role: string;
	expiresAt: number;
	sent: number[];
	member: Set<string>;
}

/** The result a client's callback receives: the same shape as the REST answer, so apps handle both the same way. */
type Ack = (result: unknown) => void;
const reply = (ack: unknown, result: unknown) => typeof ack === "function" && (ack as Ack)(result);

/**
 * Real-time chat over Socket.IO, WebSocket only (so no sticky sessions are needed behind a load balancer). Everything that matters is saved
 * by MessagingService before it is pushed down a socket, so a dropped connection loses nothing: the app asks for what it missed
 * (GET .../messages?after=<last id>) when it reconnects. Between servers, rooms are shared through Redis.
 */
export const attachChatGateway = (httpServer: HttpServer): Server => {
	const io = new Server(httpServer, { transports: ["websocket"], maxHttpBufferSize: 1_000_000, pingInterval: 20_000, pingTimeout: 20_000, connectionStateRecovery: undefined });

	const redis = getRedisClient();
	if (redis) {
		const pub = redis.duplicate();
		const sub = redis.duplicate();
		Promise.all([pub.connect(), sub.connect()])
			.then(() => io.adapter(createAdapter(pub, sub)))
			.catch((error) => console.error("[Chat] Redis adapter not available, running on this server only:", (error as Error).message));
	} else {
		console.warn("[Chat] Redis is not connected: chat works on this server only.");
	}

	setRealtimePublisher((userId, event, payload) => {
		io.to(`user:${userId}`).emit(event, payload);
	});

	// ---------------------------------------------------------------------------------------------------- who is connecting
	io.use(async (socket, next) => {
		try {
			const raw = (socket.handshake.auth?.token as string | undefined) || String(socket.handshake.headers.authorization || "").replace(/^Bearer\s+/i, "");
			if (!raw) return next(new Error("UNAUTHORIZED"));
			const payload = jwt.verify(raw, applicationConfig.tokenSecret) as jwt.JwtPayload & { id: number; role?: string };
			const session = await UserToken.findByAccessToken(raw);
			if (!session || session.userId !== payload.id) return next(new Error("UNAUTHORIZED"));
			const user = await User.findById(payload.id);
			if (!user || user.isActive === false) return next(new Error("UNAUTHORIZED"));
			const role = normalizeAuthRole(payload.role || (user as any).userType);
			if (role !== AUTH_ROLE.DOCTOR && role !== AUTH_ROLE.CONSUMER) return next(new Error("FORBIDDEN"));
			const open = await io.in(`user:${user.id}`).fetchSockets();
			if (open.length >= MAX_SOCKETS_PER_USER) return next(new Error("TOO_MANY_CONNECTIONS"));
			socket.data = { userId: user.id, role, expiresAt: (payload.exp || 0) * 1000, sent: [], member: new Set<string>() } as ChatSocketData;
			next();
		} catch (error) {
			next(new Error((error as Error).name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "UNAUTHORIZED"));
		}
	});

	io.on("connection", (socket: Socket) => {
		const data = socket.data as ChatSocketData;
		void socket.join(`user:${data.userId}`);
		// A new connection is assumed to be in the foreground until the app says otherwise
		void PresenceService.set(data.userId, socket.id, true);

		// The login token's lifetime also limits the connection: when it ends the app is told and reconnects with a fresh one
		const expiry = data.expiresAt > Date.now() ? setTimeout(() => { socket.emit("auth:expired"); socket.disconnect(true); }, Math.min(data.expiresAt - Date.now(), 2 ** 31 - 1)) : null;

		const limited = (): boolean => {
			const now = Date.now();
			data.sent = data.sent.filter((t) => now - t < RATE_LIMIT.windowMs);
			if (data.sent.length >= RATE_LIMIT.count) return true;
			data.sent.push(now);
			return false;
		};

		const peerOf = async (conversationId: unknown): Promise<number | null> => {
			if (typeof conversationId !== "string") return null;
			try {
				return await MessagingService.peerOf(data.userId, conversationId);
			} catch {
				return null;
			}
		};

		socket.on("message:send", async (payload: any, ack?: Ack) => {
			if (limited()) return reply(ack, { status: false, code: 429, message: "You are sending messages too fast. Please wait a moment.", data: { code: "RATE_LIMITED" } });
			const result = await asChatResponse(() => MessagingService.send(data.userId, String(payload?.conversationId || ""), { clientId: payload?.clientId, kind: payload?.kind, body: payload?.body, attachmentId: payload?.attachmentId })).catch((error) => {
				console.error("[Chat] send failed:", (error as Error).message);
				return { status: false, code: 500, message: "Could not send the message. Please try again.", data: { code: "SERVER_ERROR" } };
			});
			reply(ack, result);
		});

		socket.on("message:read", async (payload: any, ack?: Ack) => {
			const result = await asChatResponse(() => MessagingService.markRead(data.userId, String(payload?.conversationId || ""), payload?.upToId === undefined ? undefined : Number(payload.upToId))).catch(() => ({ status: false, code: 500, message: "Could not update read state", data: { code: "SERVER_ERROR" } }));
			reply(ack, result);
		});

		// Typing is never stored: it is passed straight to the other person and clears itself
		const typingTimers = new Map<string, NodeJS.Timeout>();
		const sendTyping = async (conversationId: unknown, typing: boolean) => {
			const peer = data.member.has(String(conversationId)) ? await peerOf(conversationId) : await peerOf(conversationId).then((p) => { if (p !== null) data.member.add(String(conversationId)); return p; });
			if (peer === null) return;
			io.to(`user:${peer}`).emit("typing", { conversationId, userId: data.userId, typing });
		};
		socket.on("typing:start", async (payload: any) => {
			if (limited()) return;
			const id = String(payload?.conversationId || "");
			await sendTyping(id, true);
			clearTimeout(typingTimers.get(id));
			typingTimers.set(id, setTimeout(() => { typingTimers.delete(id); void sendTyping(id, false); }, TYPING_AUTO_CLEAR_MS));
		});
		socket.on("typing:stop", async (payload: any) => {
			const id = String(payload?.conversationId || "");
			clearTimeout(typingTimers.get(id));
			typingTimers.delete(id);
			await sendTyping(id, false);
		});

		socket.on("presence:foreground", () => void PresenceService.set(data.userId, socket.id, true));
		socket.on("presence:background", () => void PresenceService.set(data.userId, socket.id, false));
		// Heartbeat: repeats the last known state, which keeps this connection counted
		let foreground = true;
		socket.on("presence:foreground", () => { foreground = true; });
		socket.on("presence:background", () => { foreground = false; });
		socket.on("presence:ping", () => void PresenceService.set(data.userId, socket.id, foreground));

		socket.on("disconnect", () => {
			if (expiry) clearTimeout(expiry);
			typingTimers.forEach((timer) => clearTimeout(timer));
			void PresenceService.remove(data.userId, socket.id);
		});
	});

	return io;
};
