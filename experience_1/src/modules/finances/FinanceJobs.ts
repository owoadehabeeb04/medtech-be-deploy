import { Op } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../../config";
import { isPagaBusinessConfigured } from "../../service/Payments/PagaClients";
import { DoctorEarningsService } from "./DoctorEarnings.service";
import { DoctorWithdrawal } from "./DoctorWithdrawal.model";
import { DoctorWithdrawalService } from "./DoctorWithdrawal.service";
import { alertOps } from "./FinanceAlerts";

// One number shared by every instance, so only one of them sweeps payouts at a time
const PAYOUT_SWEEPER_LOCK_ID = 7340214;
// Give a fresh withdrawal this long to finish on its own (the request that created it is still running) before the sweeper steps in
const MIN_AGE_MS = 2 * 60 * 1000;
const BATCH = 200;
// Paga answers slowly, so several payouts are checked at once (kept well under the DB pool of 10 so customer requests are never starved)
const CONCURRENCY = 4;

export interface PayoutSweepSummary {
	checked: number;
	submitted: number;
	completed: number;
	failed: number;
	stuck: number;
	errors: number;
}

/**
 * Safety net for payouts: sends the ones we reserved but never sent (a crash between the two steps), asks Paga about the ones whose answer
 * never arrived, and warns the team about any that stays unresolved. A payout is never failed by a guess: only Paga's clear answer refunds.
 */
export const sweepWithdrawals = async (now: Date = new Date()): Promise<PayoutSweepSummary> => {
	const summary: PayoutSweepSummary = { checked: 0, submitted: 0, completed: 0, failed: 0, stuck: 0, errors: 0 };
	const rows = await DoctorWithdrawal.findAll({ where: { status: "pending", createdAt: { [Op.lt]: new Date(now.getTime() - MIN_AGE_MS) } }, order: [["createdAt", "ASC"]], limit: BATCH });
	const stuckAfterMs = (applicationConfig.finance?.payoutStuckMinutes || 30) * 60 * 1000;

	const handle = async (row: DoctorWithdrawal) => {
		summary.checked += 1;
		try {
			let state;
			if (!row.submitStartedAt) {
				// Reserved but never sent
				state = await DoctorWithdrawalService.submit(row);
				summary.submitted += 1;
			} else {
				state = await DoctorWithdrawalService.resolve(row);
			}
			if (state === "success") summary.completed += 1;
			else if (state === "failed") summary.failed += 1;
			else if (now.getTime() - row.createdAt.getTime() > stuckAfterMs) {
				summary.stuck += 1;
				await alertOps(`wd-stuck-${row.reference}`, "A payout is still unresolved", `Withdrawal ${row.reference} has been pending for more than ${Math.round(stuckAfterMs / 60000)} minutes. Check it in the Paga business portal.`);
			}
		} catch (error) {
			summary.errors += 1;
			console.error(`[PayoutSweeper] ${row.reference}:`, (error as Error).message);
		}
	};
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, async () => {
		while (next < rows.length) await handle(rows[next++]);
	}));
	return summary;
};

export const runPayoutSweeperOnce = async (sequelize: Sequelize): Promise<PayoutSweepSummary | null> => {
	if (!isPagaBusinessConfigured()) return null;
	return sequelize.transaction(async (t) => {
		const [rows]: any = await sequelize.query("SELECT pg_try_advisory_xact_lock(:id) AS locked", { replacements: { id: PAYOUT_SWEEPER_LOCK_ID }, transaction: t });
		if (!rows?.[0]?.locked) return null;
		return sweepWithdrawals();
	});
};

export const releaseEarnings = () => DoctorEarningsService.releaseDue();
