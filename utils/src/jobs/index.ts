import { Job, Queue, Worker } from "bullmq";
import IORedis from "ioredis";

/** What a job run returns: a small summary (numbers, text, true/false). It is stored with the run, so keep it small. */
export type JobResult = Record<string, string | number | boolean | null> | void;

export interface JobDefinition {
  /** Unique within the service, e.g. "payment-sweeper". Used as the schedule key and shown in the admin overview. */
  name: string;
  /** Run every this many milliseconds. */
  everyMs: number;
  /** Timer fallback only: also run once this long after start. With BullMQ the first run happens when the job is first registered, and a run missed while every server was down starts as soon as one is back, so this is not needed. */
  runOnStartAfterMs?: number;
  /** One pass of the job. It must be safe to run twice at once (the jobs keep their own database locks) and safe to repeat. */
  run: () => Promise<JobResult>;
  /** Tries per run when it throws (default 2, with exponential backoff). Jobs that catch their own errors rarely use this. */
  attempts?: number;
  /** First wait before a retry, doubling each time (default 30 seconds). */
  backoffMs?: number;
  /** How long one run may take before it is treated as stuck (default 5 minutes). */
  lockDurationMs?: number;
}

export interface JobsRedisConfig {
  /** redis:// or rediss:// (Render Key Value gives this as REDIS_URL). Wins over host/port. */
  url?: string;
  host?: string;
  port?: number;
  password?: string;
}

export interface StartJobsOptions {
  /** Service name, used in the queue name: "merchant", "experience_1". Two services never share a queue. */
  service: string;
  redis: JobsRedisConfig;
  /** Redis key prefix. Different environments sharing one Redis must use different prefixes. Default "medtech". */
  prefix?: string;
  jobs: JobDefinition[];
  /** false switches every job off (JOBS_ENABLED=false). */
  enabled?: boolean;
  /** How many different jobs may run at the same time in this process (default 3). */
  concurrency?: number;
  /** Give up waiting for Redis at start after this long and run the jobs as plain timers instead (default 10 s). */
  connectTimeoutMs?: number;
  log?: { info: (...args: any[]) => void; warn: (...args: any[]) => void; error: (...args: any[]) => void };
}

export interface JobRunInfo {
  status: "completed" | "failed";
  finishedAt: string | null;
  durationMs: number | null;
  attempts: number;
  result?: unknown;
  error?: string;
}

export interface JobsOverview {
  mode: "bullmq" | "timer" | "off";
  service: string;
  queue: string | null;
  counts: Record<string, number>;
  jobs: Array<{ name: string; everyMs: number; nextRunAt: string | null; lastRun: JobRunInfo | null; lastFailure: JobRunInfo | null }>;
  recentFailures: Array<{ name: string; finishedAt: string | null; attempts: number; error: string }>;
}

export interface JobsRuntime {
  mode: "bullmq" | "timer" | "off";
  overview(): Promise<JobsOverview>;
  /** Queue one extra run of a job now (any server picks it up). Returns false if there is no such job. */
  runNow(name: string): Promise<boolean>;
  close(): Promise<void>;
}

const hasRedis = (redis: JobsRedisConfig) => Boolean(redis.url || redis.host);

const newConnection = (redis: JobsRedisConfig, lazy = true) => {
  const common = { maxRetriesPerRequest: null as null, lazyConnect: lazy, enableReadyCheck: true };
  return redis.url
    ? new IORedis(redis.url, common)
    : new IORedis({ host: redis.host, port: redis.port || 6379, password: redis.password || undefined, ...common });
};

const iso = (ms?: number | null) => (ms ? new Date(ms).toISOString() : null);

const runInfo = (job: Job): JobRunInfo => ({
  status: job.failedReason ? "failed" : "completed",
  finishedAt: iso(job.finishedOn),
  durationMs: job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : null,
  attempts: job.attemptsMade,
  ...(job.failedReason ? { error: job.failedReason } : { result: job.returnvalue }),
});

/**
 * Starts the service's background jobs.
 *
 * - With Redis: every job is a BullMQ repeatable job. Any number of servers can run; BullMQ hands each run to exactly one of them. A run that
 *   throws is retried with backoff, and every run (and failure) is kept for the admin overview. Jobs added or removed in code are added or
 *   removed from Redis at the next start.
 * - Without Redis, or if Redis cannot be reached at start: the same jobs run as plain in-process timers, with a loud warning. The jobs keep
 *   their own database locks, so this is safe, just without the history, retries or sharing between servers.
 *
 * It never throws: a problem with Redis must not stop the server from starting.
 */
export const startJobs = async (options: StartJobsOptions): Promise<JobsRuntime> => {
  const log = options.log || console;
  const jobs = options.jobs;
  const byName = new Map(jobs.map((job) => [job.name, job]));

  if (options.enabled === false) {
    log.info(`[Jobs] ${options.service}: background jobs are switched off (JOBS_ENABLED=false)`);
    const off: JobsRuntime = {
      mode: "off",
      overview: async (): Promise<JobsOverview> => ({ mode: "off", service: options.service, queue: null, counts: {}, jobs: [], recentFailures: [] }),
      runNow: async (_name: string): Promise<boolean> => false,
      close: async (): Promise<void> => undefined,
    };
    return off;
  }
  if (new Set(jobs.map((job) => job.name)).size !== jobs.length) throw new Error("Job names must be unique");

  const startTimers = (reason: string): JobsRuntime => {
    log.warn(`[Jobs] ${options.service}: ${reason}. Running ${jobs.length} job(s) as in-process timers (no retries, history or sharing between servers).`);
    const timers: NodeJS.Timeout[] = [];
    const last = new Map<string, JobRunInfo>();
    const running = new Set<string>();
    const execute = async (job: JobDefinition) => {
      if (running.has(job.name)) return;
      running.add(job.name);
      const started = Date.now();
      try {
        const result = await job.run();
        last.set(job.name, { status: "completed", finishedAt: new Date().toISOString(), durationMs: Date.now() - started, attempts: 1, result });
      } catch (error) {
        log.error(`[Jobs] ${job.name} failed:`, (error as Error).message);
        last.set(job.name, { status: "failed", finishedAt: new Date().toISOString(), durationMs: Date.now() - started, attempts: 1, error: (error as Error).message });
      } finally {
        running.delete(job.name);
      }
    };
    for (const job of jobs) {
      timers.push(setInterval(() => void execute(job), job.everyMs).unref());
      if (job.runOnStartAfterMs !== undefined) timers.push(setTimeout(() => void execute(job), job.runOnStartAfterMs).unref());
    }
    const timerRuntime: JobsRuntime = {
      mode: "timer",
      overview: async (): Promise<JobsOverview> => ({
        mode: "timer", service: options.service, queue: null, counts: {},
        jobs: jobs.map((job): JobsOverview["jobs"][number] => ({ name: job.name, everyMs: job.everyMs, nextRunAt: null, lastRun: last.get(job.name) || null, lastFailure: last.get(job.name)?.status === "failed" ? last.get(job.name)! : null })),
        recentFailures: [...last.entries()].filter(([, info]) => info.status === "failed").map(([name, info]) => ({ name, finishedAt: info.finishedAt, attempts: info.attempts, error: info.error || "" })),
      }),
      runNow: async (name: string): Promise<boolean> => { const job = byName.get(name); if (!job) return false; void execute(job); return true; },
      close: async (): Promise<void> => { timers.forEach((t) => clearTimeout(t)); },
    };
    return timerRuntime;
  };

  if (!hasRedis(options.redis)) return startTimers("no Redis is configured (set REDIS_URL)");

  // Connect first, with a time limit, so a missing Redis never blocks the server
  const queueName = `${options.service}-jobs`;
  const prefix = options.prefix || "medtech";
  const workerConnection = newConnection(options.redis);
  const queueConnection = newConnection(options.redis);
  let lastErrorAt = 0;
  for (const connection of [workerConnection, queueConnection]) {
    connection.on("error", (error) => {
      if (Date.now() - lastErrorAt > 30000) { lastErrorAt = Date.now(); log.error(`[Jobs] ${options.service}: Redis error: ${error.message}`); }
    });
  }
  try {
    await Promise.race([
      Promise.all([workerConnection.connect(), queueConnection.connect()]),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Redis did not answer within ${options.connectTimeoutMs ?? 10000} ms`)), options.connectTimeoutMs ?? 10000)),
    ]);
  } catch (error) {
    workerConnection.disconnect();
    queueConnection.disconnect();
    log.error(`[Jobs] ${options.service}: cannot reach Redis: ${(error as Error).message}`);
    return startTimers("Redis is not reachable");
  }

  const queue = new Queue(queueName, { connection: queueConnection, prefix });
  const worker = new Worker(
    queueName,
    async (job) => {
      const definition = byName.get(job.name);
      if (!definition) return { skipped: "unknown job" };
      const result = await definition.run();
      // Keep only a small, plain summary
      return result && typeof result === "object" ? JSON.parse(JSON.stringify(result)) : { ok: true };
    },
    { connection: workerConnection, prefix, concurrency: options.concurrency ?? 3, lockDuration: Math.max(...jobs.map((j) => j.lockDurationMs ?? 5 * 60 * 1000), 60000) }
  );
  worker.on("failed", (job, error) => log.error(`[Jobs] ${job?.name} failed (attempt ${job?.attemptsMade}/${job?.opts?.attempts ?? 1}): ${error.message}`));
  worker.on("error", (error) => {
    if (Date.now() - lastErrorAt > 30000) { lastErrorAt = Date.now(); log.error(`[Jobs] ${options.service}: worker error: ${error.message}`); }
  });

  // Make Redis match the code: add or update every job, remove any that no longer exist
  try {
    const existing = await queue.getJobSchedulers(0, 200);
    for (const scheduler of existing) {
      if (!byName.has(scheduler.key)) await queue.removeJobScheduler(scheduler.key);
    }
    for (const job of jobs) {
      await queue.upsertJobScheduler(
        job.name,
        { every: job.everyMs },
        { name: job.name, data: {}, opts: { attempts: job.attempts ?? 2, backoff: { type: "exponential", delay: job.backoffMs ?? 30000 }, removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } } }
      );
    }
  } catch (error) {
    log.error(`[Jobs] ${options.service}: could not register the jobs in Redis: ${(error as Error).message}`);
  }
  log.info(`[Jobs] ${options.service}: ${jobs.length} job(s) scheduled on BullMQ queue "${queueName}": ${jobs.map((j) => `${j.name} every ${Math.round(j.everyMs / 1000)}s`).join(", ")}`);

  const bullRuntime: JobsRuntime = {
    mode: "bullmq",
    overview: async (): Promise<JobsOverview> => {
      const [counts, schedulers, done, failed] = await Promise.all([
        queue.getJobCounts("waiting", "active", "delayed", "completed", "failed"),
        queue.getJobSchedulers(0, 200),
        queue.getJobs(["completed"], 0, 300, false),
        queue.getJobs(["failed"], 0, 300, false),
      ]);
      const latest = (list: Job[], name: string) => list.filter((j) => j.name === name).sort((a, b) => (b.finishedOn || 0) - (a.finishedOn || 0))[0];
      return {
        mode: "bullmq" as const,
        service: options.service,
        queue: `${prefix}:${queueName}`,
        counts,
        jobs: jobs.map((job): JobsOverview["jobs"][number] => {
          const lastDone = latest(done, job.name), lastFail = latest(failed, job.name);
          const lastAny = [lastDone, lastFail].filter(Boolean).sort((a, b) => (b!.finishedOn || 0) - (a!.finishedOn || 0))[0];
          return {
            name: job.name,
            everyMs: job.everyMs,
            nextRunAt: iso(schedulers.find((sch) => sch.key === job.name)?.next ?? null),
            lastRun: lastAny ? runInfo(lastAny) : null,
            lastFailure: lastFail ? runInfo(lastFail) : null,
          };
        }),
        recentFailures: failed.sort((a, b) => (b.finishedOn || 0) - (a.finishedOn || 0)).slice(0, 20).map((j) => ({ name: j.name, finishedAt: iso(j.finishedOn), attempts: j.attemptsMade, error: j.failedReason || "" })),
      };
    },
    runNow: async (name: string): Promise<boolean> => {
      if (!byName.has(name)) return false;
      await queue.add(name, { manual: true }, { jobId: `manual-${name}-${Date.now()}`, removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } });
      return true;
    },
    close: async (): Promise<void> => {
      await worker.close().catch((): void => undefined);
      await queue.close().catch((): void => undefined);
      workerConnection.disconnect();
      queueConnection.disconnect();
    },
  };
  return bullRuntime;
};
