import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../../config";
import { ReconciliationService } from "./Reconciliation.service";
import { ReconciliationReport } from "./ReconciliationReport.model";

// One number shared by every instance, so only one of them runs the reconciliation at a time
const RECONCILIATION_LOCK_ID = 7340513;

/** Hour of the day in Africa/Lagos (0-23). */
const lagosHour = (now: Date) => Number(now.toLocaleString("en-GB", { timeZone: "Africa/Lagos", hour: "2-digit", hour12: false })) % 24;

/**
 * Runs the daily report once the configured hour has passed and today's report does not exist yet. Safe on several servers (advisory lock)
 * and safe to call often: after today's report exists it does nothing.
 */
export const runReconciliationIfDue = async (sequelize: Sequelize, now: Date = new Date()): Promise<ReconciliationReport | null> => {
	const cfg = applicationConfig.reconciliation!;
	if (lagosHour(now) < cfg.hour) return null;
	return sequelize.transaction(async (t) => {
		const [rows]: any = await sequelize.query("SELECT pg_try_advisory_xact_lock(:id) AS locked", { replacements: { id: RECONCILIATION_LOCK_ID }, transaction: t });
		if (!rows?.[0]?.locked) return null;
		if (await ReconciliationReport.findOne({ where: { runDate: ReconciliationService.today(now) }, transaction: t })) return null;
		return ReconciliationService.run("schedule", now);
	});
};
