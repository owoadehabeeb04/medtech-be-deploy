import { NextFunction, Request, Response } from "express";
import { getJobsRuntime } from "../../core/jobs";

/**
 * @swagger
 * /api/v1/merchant/internal/jobs:
 *   get:
 *     summary: Background jobs overview (admin, internal)
 *     description: >
 *       Every recurring job of the merchant service with its schedule, the next run, the last run (status, how long, a small summary) and
 *       the last failure, plus recent failures and queue counts. mode is bullmq (Redis), timer (no Redis: in-process timers, no history
 *       across restarts) or off. Read-only. Protected by the internal signature until the admin login exists.
 *     tags: [Admin Jobs]
 *     security: [{ internalAuth: [] }]
 *     responses:
 *       200: { description: Jobs overview }
 *       401: { description: Missing or invalid internal signature }
 *       503: { description: Jobs have not started yet }
 */
export const jobsOverview = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const runtime = getJobsRuntime();
    if (!runtime) {
      res.status(503);
      res.response = { statusCode: 503, message: "Background jobs have not started yet" };
      return next();
    }
    res.status(200);
    res.response = { statusCode: 200, message: "Background jobs", data: await runtime.overview() };
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * @swagger
 * /api/v1/merchant/internal/jobs/{name}/run:
 *   post:
 *     summary: Run a background job now (admin, internal)
 *     description: Queues one extra run of the job. Any server picks it up. The job is the same safe pass that runs on schedule (it locks its own work), so running it by hand cannot double-process anything.
 *     tags: [Admin Jobs]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - { in: path, name: name, required: true, schema: { type: string, example: "payment-sweeper" } }
 *     responses:
 *       202: { description: Queued }
 *       401: { description: Missing or invalid internal signature }
 *       404: { description: No such job }
 *       503: { description: Jobs have not started yet }
 */
export const runJobNow = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const runtime = getJobsRuntime();
    if (!runtime) {
      res.status(503);
      res.response = { statusCode: 503, message: "Background jobs have not started yet" };
      return next();
    }
    const queued = await runtime.runNow(String(req.params.name || ""));
    res.status(queued ? 202 : 404);
    res.response = queued ? { statusCode: 202, message: "Job queued" } : { statusCode: 404, message: "No such job" };
    return next();
  } catch (error) {
    return next(error);
  }
};
