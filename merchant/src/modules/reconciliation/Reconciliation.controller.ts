import { NextFunction, Request, Response } from "express";
import { ReconciliationService } from "./Reconciliation.service";
import { ReconciliationReport } from "./ReconciliationReport.model";

const summary = (report: ReconciliationReport) => ({
  id: report.id,
  runDate: report.runDate,
  status: report.status,
  criticalCount: report.criticalCount,
  warningCount: report.warningCount,
  trigger: report.trigger,
  startedAt: report.startedAt,
  finishedAt: report.finishedAt,
  findings: report.findings.map((f) => ({ code: f.code, severity: f.severity, title: f.title, count: f.count })),
});

/**
 * @swagger
 * /api/v1/merchant/internal/reconciliation:
 *   get:
 *     summary: List daily reconciliation reports (admin, internal)
 *     description: Newest first (default 30). Each row is a short summary with the findings (code, severity, title, count). Read-only. Protected by the internal signature until the admin login exists.
 *     tags: [Admin Reconciliation]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 120, default: 30 } }
 *     responses:
 *       200: { description: Reports }
 *       401: { description: Missing or invalid internal signature }
 */
export const listReports = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 120);
    const rows = await ReconciliationReport.findAll({ order: [["runDate", "DESC"]], limit });
    res.status(200);
    res.response = { statusCode: 200, message: "Reconciliation reports", data: rows.map(summary) };
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * @swagger
 * /api/v1/merchant/internal/reconciliation/{date}:
 *   get:
 *     summary: One daily reconciliation report in full (admin, internal)
 *     description: Totals for the last 24 hours before the run, and every finding with up to 20 example rows. Date is YYYY-MM-DD (Africa/Lagos).
 *     tags: [Admin Reconciliation]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - { in: path, name: date, required: true, schema: { type: string, example: "2026-12-02" } }
 *     responses:
 *       200: { description: The report }
 *       400: { description: Invalid date }
 *       401: { description: Missing or invalid internal signature }
 *       404: { description: No report for that date }
 */
export const getReport = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const date = String(req.params.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.status(400);
      res.response = { statusCode: 400, message: "date must look like 2026-12-02" };
      return next();
    }
    const report = await ReconciliationReport.findOne({ where: { runDate: date } });
    res.status(report ? 200 : 404);
    res.response = report ? { statusCode: 200, message: "Reconciliation report", data: report } : { statusCode: 404, message: "No report for that date" };
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * @swagger
 * /api/v1/merchant/internal/reconciliation/run:
 *   post:
 *     summary: Run the reconciliation now (admin, internal)
 *     description: Runs every check immediately and saves (or replaces) today's report. Read-only on money; it never changes an order, a payment or a wallet.
 *     tags: [Admin Reconciliation]
 *     security: [{ internalAuth: [] }]
 *     responses:
 *       200: { description: The report that was just produced }
 *       401: { description: Missing or invalid internal signature }
 */
export const runNow = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const report = await ReconciliationService.run("manual");
    res.status(200);
    res.response = { statusCode: 200, message: "Reconciliation finished", data: report };
    return next();
  } catch (error) {
    return next(error);
  }
};
