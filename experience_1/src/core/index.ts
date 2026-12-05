import express from "express";
import { Application } from "express";
import { bootstrapRequestContext } from "./context";
import routes from "./routes";
import { errorHandler } from "../middlewares/error.middleware";
import { notFoundHandler } from "../middlewares/not-found.middleware";
import { applicationConfig } from "../config";
import redisInit, { closeRedis } from "../utils/redisInit";
import { User } from "../modules/users/User.model";
import { attachChatGateway } from "../modules/messaging/Chat.gateway";
import handleApplicationResponses from "./responseContext";
import rateLimit from "express-rate-limit";
import { monitorEventLoopDelay } from "perf_hooks";
import eventListeners from "../observers/user.observer";
import { startExperienceJobs } from "./jobs";
import type { JobsRuntime } from "@medtech/utils";
const timezone = "Africa/Lagos";
process.env.TZ = timezone;

const { rateLimitOptions, serverPort } = applicationConfig;

/**
 * Every 30 seconds, say so when the server itself was too busy to answer (event loop lag) or when requests wait for a database connection.
 * This tells a starved CPU apart from a slow database in the Render logs.
 */
const startRuntimeHealthLog = () => {
	const histogram = monitorEventLoopDelay({ resolution: 20 });
	histogram.enable();
	setInterval(() => {
		const p99 = histogram.percentile(99) / 1e6;
		const max = histogram.max / 1e6;
		histogram.reset();
		const pool = (User.sequelize as any)?.connectionManager?.pool;
		const waiting = pool?.waiting ?? 0;
		if (p99 > 200 || max > 1000 || waiting > 0) console.warn(`[Runtime] event-loop lag p99=${Math.round(p99)}ms max=${Math.round(max)}ms, requests waiting for a database connection=${waiting}`);
	}, 30000).unref();
};

export type RequestContextType = Awaited<ReturnType<typeof bootstrapRequestContext>>;

declare global {
	namespace Express {
		interface Request {
			context: RequestContextType;
		}
		interface Response {
			response?: {
				statusCode?: number;
				message?: string;
				data?: unknown;
			};
		}
	}
}

let requestContext: RequestContextType;
let listenersBootstrapped = false;

const app: Application = express();

app.set("trust proxy", 1);

const limiter = rateLimit({
	windowMs: rateLimitOptions.duration,
	max: rateLimitOptions.maxRequestsPerMinute,
	message: {
		status: 429,
		message: "Too many requests from this IP. Try again in a minute.",
	},
	standardHeaders: true,
	legacyHeaders: false,
	skip: (req) => process.env.COMBINED_DEPLOYMENT === "true" && req.path === "/api/v1/main/health",
});

app.use(limiter);

app.use(express.static("asset"));
// app.use(express.static("public"));

app.use(async (req, _, next) => {
	req.context = { ...requestContext };
	return next();
});

routes(app);

app.use(handleApplicationResponses);

app.use(errorHandler);

app.use(notFoundHandler);

export const startServer = async (): Promise<void> => {
	requestContext = await bootstrapRequestContext();
	await redisInit();

	if (!listenersBootstrapped) {
		eventListeners();
		listenersBootstrapped = true;
	}

	const server = app.listen(serverPort, process.env.HOST || "0.0.0.0");
	startRuntimeHealthLog();
	// Real-time chat shares this HTTP server (WebSocket upgrade on the same port)
	attachChatGateway(server);
	startRuntimeHealthLog();
	await new Promise<void>((resolve, reject) => {
		server.once("listening", resolve);
		server.once("error", reject);
	});
	// Background jobs (payment sweeper, order sync to pharmacies, daily reconciliation) run on BullMQ. Started in the background so a slow or
	// missing Redis never delays the server; without Redis they fall back to timers. In the combined container they wait for the parent's
	// "start-workers" message, as the order sync worker always did.
	let jobs: JobsRuntime | null = null;
	const beginJobs = () => {
		void startExperienceJobs(requestContext.sequelize)
			.then((runtime) => { jobs = runtime; })
			.catch((error) => console.error("[Jobs] could not start:", (error as Error).message));
	};
	if (process.env.COMBINED_DEPLOYMENT === "true" && process.send) {
		process.on("message", (message: any) => {
			if (message?.type === "start-workers") beginJobs();
		});
	} else {
		beginJobs();
	}
	let stopping = false;
	const shutdown = async () => {
		if (stopping) return;
		stopping = true;
		const deadline = setTimeout(() => process.exit(1), 20000);
		try {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (jobs) await jobs.close();
			await closeRedis();
			await requestContext.sequelize.close();
			clearTimeout(deadline);
			process.exit(0);
		} catch {
			process.exit(1);
		}
	};
	process.once("SIGTERM", () => void shutdown());
	process.once("SIGINT", () => void shutdown());
	console.log(`Server started on ${serverPort}`);
	process.send?.({ type: "ready" });
};
