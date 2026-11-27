import { Op } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../../config";
import { isPagaCheckoutConfigured } from "../../service/Payments/PagaClients";
import { DrugstorePayment } from "./DrugstorePayment.model";
import { DrugstorePaymentService, PaymentUnavailableError } from "./DrugstorePayment.service";

// One number shared by every instance, so only one of them sweeps at a time
const SWEEPER_LOCK_ID = 7340213;
const BATCH = 50;
let warnedNotConfigured = false;

export interface SweepSummary {
	checked: number;
	credited: number;
	expired: number;
	errors: number;
}

/**
 * Safety net for payments whose webhook never arrived or whose customer never came back: asks Paga about every payment still
 * pending (and recently expired ones, in case money arrives late), applies the paid ones through the same settle function as
 * everything else, and expires the ones nobody paid. A payment is never failed because Paga said "not yet".
 */
export const sweepPayments = async (now: Date = new Date()): Promise<SweepSummary> => {
	const cfg = applicationConfig.payments!;
	const summary: SweepSummary = { checked: 0, credited: 0, expired: 0, errors: 0 };
	const olderThan = new Date(now.getTime() - cfg.sweeperMinAgeMs);
	const lateCutoff = new Date(now.getTime() - cfg.lateSuccessWindowDays * 24 * 3600 * 1000);

	const candidates = await DrugstorePayment.findAll({
		where: {
			provider: "paga",
			createdAt: { [Op.lt]: olderThan, [Op.gt]: lateCutoff },
			status: { [Op.in]: ["pending", "expired", "cancelled"] },
		},
		order: [["createdAt", "ASC"]],
		limit: BATCH,
	});

	for (const payment of candidates) {
		summary.checked += 1;
		try {
			// The network call is made with NO lock held; settle() takes the lock and re-checks everything itself
			const check = await DrugstorePaymentService.check(payment);
			if (check.state === "paid") {
				const result = await DrugstorePaymentService.settle(payment.reference, { source: "sweeper", paidKobo: check.paidKobo });
				if (result.outcome === "credited") summary.credited += 1;
			} else if (check.state === "waiting" && payment.status === "pending" && payment.expiresAt < now) {
				if (await DrugstorePaymentService.expire(payment)) summary.expired += 1;
			}
		} catch (error) {
			summary.errors += 1;
			if (!(error instanceof PaymentUnavailableError)) console.error(`[Sweeper] ${payment.reference}:`, (error as Error).message);
		}
	}
	return summary;
};

/** Run one sweep, but only if no other instance is already doing so. */
export const runSweeperOnce = async (sequelize: Sequelize): Promise<SweepSummary | null> => {
	if (!isPagaCheckoutConfigured()) {
		if (!warnedNotConfigured) console.warn("[Sweeper] Paga keys are not configured; payment sweeper has nothing to do");
		warnedNotConfigured = true;
		return null;
	}
	return sequelize.transaction(async (t) => {
		const [rows]: any = await sequelize.query("SELECT pg_try_advisory_xact_lock(:id) AS locked", { replacements: { id: SWEEPER_LOCK_ID }, transaction: t });
		if (!rows?.[0]?.locked) return null;
		return sweepPayments();
	});
};

export const scheduleSweeper = (sequelize: Sequelize): void => {
	const cfg = applicationConfig.payments!;
	if (!cfg.sweeperEnabled) {
		console.log("[Sweeper] payment sweeper is switched off (PAYMENT_SWEEPER_ENABLED=false)");
		return;
	}
	console.log(`[Sweeper] payment sweeper scheduled every ${Math.round(cfg.sweeperIntervalMs / 1000)}s`);
	let running = false;
	const tick = async () => {
		if (running) return;
		running = true;
		try {
			const summary = await runSweeperOnce(sequelize);
			if (summary && (summary.credited || summary.expired || summary.errors)) console.log("[Sweeper]", summary);
		} catch (error) {
			console.error("[Sweeper] run failed:", (error as Error).message);
		} finally {
			running = false;
		}
	};
	setInterval(tick, cfg.sweeperIntervalMs).unref();
};
