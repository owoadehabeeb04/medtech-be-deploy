import { QueryTypes } from "sequelize";
import { applicationConfig } from "../../config";
import SendEmail from "../../utils/SendEmail";
import { ReconciliationFinding, ReconciliationReport } from "./ReconciliationReport.model";

type Check = { code: string; severity: "critical" | "warning"; title: string; explain: string; rows: string };

// Every check is a plain read-only SELECT that returns the rows that are WRONG. No rows means the check passes.
// Money columns here: payments/refunds are kobo; orders.total_amount is naira; wallet columns are kobo.
export const CHECKS: Check[] = [
	{
		code: "payment_success_unapplied",
		severity: "critical",
		title: "A successful payment was never applied",
		explain: "Paga paid, our payment row says success, but it was applied to neither an order nor a wallet. The customer may be out of pocket.",
		rows: `SELECT reference, purpose, user_id, order_id, amount_kobo, settled_at FROM drugstore_payments WHERE status = 'success' AND applied_as IS NULL`,
	},
	{
		code: "order_payment_not_on_order",
		severity: "critical",
		title: "A payment says it paid an order, but the order is not paid",
		explain: "The payment row says it paid this order, but the order is not marked paid (or refunded).",
		rows: `SELECT p.reference, p.order_id, p.amount_kobo FROM drugstore_payments p WHERE p.purpose = 'order' AND p.status = 'success' AND p.applied_as = 'order_paid'
			AND NOT EXISTS (SELECT 1 FROM drugstore_orders o WHERE o.id = p.order_id AND o.payment_status IN ('paid','refunded','partially_refunded'))`,
	},
	{
		code: "wallet_credit_missing",
		severity: "critical",
		title: "A payment says it credited a wallet, but there is no wallet credit",
		explain: "The payment row says the money went to the wallet, but no wallet transaction carries its reference.",
		rows: `SELECT p.reference, p.user_id, p.amount_kobo FROM drugstore_payments p WHERE p.status = 'success' AND p.applied_as = 'wallet_credit'
			AND NOT EXISTS (SELECT 1 FROM drugstore_wallet_transactions t WHERE t.reference = p.reference)`,
	},
	{
		code: "payment_applied_twice",
		severity: "critical",
		title: "A payment paid an order AND credited a wallet",
		explain: "The same payment reference appears on a paid order and as a wallet credit: the money was counted twice.",
		rows: `SELECT p.reference, p.order_id, p.amount_kobo FROM drugstore_payments p WHERE p.purpose = 'order' AND p.applied_as = 'order_paid'
			AND EXISTS (SELECT 1 FROM drugstore_wallet_transactions t WHERE t.reference = p.reference)`,
	},
	{
		code: "wallet_ledger_mismatch",
		severity: "critical",
		title: "A wallet balance does not match its history",
		explain: "The balance is not the total of the wallet's credits minus its debits. Money was added or removed without a record.",
		rows: `SELECT w.id AS wallet_id, w.user_id, w.balance AS balance_kobo, COALESCE(s.total, 0)::bigint AS history_kobo
			FROM drugstore_wallets w LEFT JOIN (SELECT wallet_id, SUM(CASE WHEN type = 'credit' THEN amount ELSE -amount END) AS total FROM drugstore_wallet_transactions GROUP BY wallet_id) s ON s.wallet_id = w.id
			WHERE w.balance <> COALESCE(s.total, 0)`,
	},
	{
		code: "wallet_negative",
		severity: "critical",
		title: "A wallet has a negative balance",
		explain: "A customer wallet is below zero, which should be impossible.",
		rows: `SELECT id AS wallet_id, user_id, balance AS balance_kobo FROM drugstore_wallets WHERE balance < 0`,
	},
	{
		code: "refund_exceeds_paid",
		severity: "critical",
		title: "An order was refunded more than it cost",
		explain: "The refunds on this order add up to more than the amount paid.",
		rows: `SELECT r.order_id, SUM(r.amount_kobo) AS refunded_kobo, ROUND(o.total_amount * 100)::bigint AS paid_kobo FROM drugstore_refunds r JOIN drugstore_orders o ON o.id = r.order_id
			WHERE r.status IN ('completed','pending_external') GROUP BY r.order_id, o.total_amount HAVING SUM(r.amount_kobo) > ROUND(o.total_amount * 100)`,
	},
	{
		code: "refund_without_wallet_credit",
		severity: "critical",
		title: "A wallet refund has no wallet credit",
		explain: "The refund record says it was returned to the wallet, but no wallet transaction exists for it.",
		rows: `SELECT r.id AS refund_id, r.order_id, r.amount_kobo, r.wallet_reference FROM drugstore_refunds r WHERE r.destination = 'wallet' AND r.status = 'completed'
			AND NOT EXISTS (SELECT 1 FROM drugstore_wallet_transactions t WHERE t.reference = r.wallet_reference)`,
	},
	{
		code: "order_refund_total_mismatch",
		severity: "warning",
		title: "An order's refunded amount differs from its refund records",
		explain: "The 'refunded so far' on the order does not equal the sum of its completed refunds.",
		rows: `SELECT o.id AS order_id, o.order_code, ROUND(o.refunded_amount * 100)::bigint AS order_says_kobo, s.total AS records_say_kobo
			FROM drugstore_orders o JOIN (SELECT order_id, SUM(amount_kobo) AS total FROM drugstore_refunds WHERE status IN ('completed','pending_external') GROUP BY order_id) s ON s.order_id = o.id
			WHERE ROUND(o.refunded_amount * 100) <> s.total`,
	},
	{
		code: "cancelled_paid_not_refunded",
		severity: "critical",
		title: "A paid order was cancelled but not refunded",
		explain: "The customer paid, the order is cancelled, and no refund was made (allowing 10 minutes for one in progress). Pay-in-store orders are excluded.",
		rows: `SELECT id AS order_id, order_code, user_id, payment_method, total_amount, updated_at FROM drugstore_orders
			WHERE payment_status = 'paid' AND delivery_status = 'cancelled' AND payment_method <> 'pay_in_store' AND updated_at < now() - interval '10 minutes'`,
	},
	{
		code: "refunded_open_at_pharmacy",
		severity: "critical",
		title: "A refunded order is still open at the pharmacy",
		explain: "The customer was refunded, but the pharmacy's copy of the order could not be cancelled. The pharmacy may still fill it.",
		rows: `SELECT id AS order_id, order_code, merchant_id, merchant_sync_last_error FROM drugstore_orders WHERE merchant_sync_last_error LIKE 'Refunded, but the pharmacy%'`,
	},
	{
		code: "paid_not_at_pharmacy",
		severity: "warning",
		title: "A paid order has not reached the pharmacy",
		explain: "Paid more than 2 hours ago, not cancelled, and still not delivered to the pharmacy.",
		rows: `SELECT id AS order_id, order_code, merchant_id, merchant_sync_status, payment_verified_at, merchant_sync_last_error FROM drugstore_orders
			WHERE payment_status = 'paid' AND merchant_sync_status <> 'synced' AND delivery_status <> 'cancelled' AND payment_verified_at < now() - interval '2 hours'`,
	},
	{
		code: "pending_payment_overdue",
		severity: "warning",
		title: "A payment is still pending long after it expired",
		explain: "The payment sweeper should have closed it an hour after its expiry. It may not be running.",
		rows: `SELECT reference, purpose, user_id, amount_kobo, expires_at FROM drugstore_payments WHERE status = 'pending' AND expires_at < now() - interval '1 hour'`,
	},
	{
		code: "unmatched_payment_open",
		severity: "warning",
		title: "Money received that nobody has resolved",
		explain: "Paga reported a payment we could not match (unknown reference or a different amount). Someone must resolve it.",
		rows: `SELECT id, reference, amount_kobo, reason, created_at FROM drugstore_unmatched_payments WHERE resolved_at IS NULL`,
	},
	{
		code: "webhook_failed",
		severity: "warning",
		title: "Paga notifications failed to process",
		explain: "A Paga notification failed in the last 24 hours, or has been 'received' but not processed for over an hour.",
		rows: `SELECT id, reference, status, error, created_at FROM drugstore_payment_webhook_events
			WHERE (status = 'failed' AND created_at > now() - interval '24 hours') OR (status = 'received' AND signature_valid = true AND created_at < now() - interval '1 hour')`,
	},
];

const num = (value: unknown) => Number(value ?? 0);

export class ReconciliationService {
	/** Africa/Lagos calendar date, e.g. 2026-12-02 */
	static today(now: Date = new Date()): string {
		return now.toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
	}

	static async totals(): Promise<Record<string, unknown>> {
		const sequelize = ReconciliationReport.sequelize!;
		const q = async (sql: string) => (await sequelize.query(sql, { type: QueryTypes.SELECT })) as any[];
		const [payments, orders, refunds, wallets, spent] = await Promise.all([
			q(`SELECT purpose, count(*)::int AS n, COALESCE(SUM(amount_kobo),0)::bigint AS kobo FROM drugstore_payments WHERE status = 'success' AND settled_at > now() - interval '24 hours' GROUP BY purpose`),
			q(`SELECT count(*)::int AS n, COALESCE(SUM(ROUND(total_amount*100)),0)::bigint AS kobo FROM drugstore_orders WHERE payment_status IN ('paid','refunded','partially_refunded') AND payment_verified_at > now() - interval '24 hours'`),
			q(`SELECT reason_code, count(*)::int AS n, COALESCE(SUM(amount_kobo),0)::bigint AS kobo FROM drugstore_refunds WHERE created_at > now() - interval '24 hours' AND status IN ('completed','pending_external') GROUP BY reason_code`),
			q(`SELECT count(*)::int AS wallets, COALESCE(SUM(balance),0)::bigint AS owed_kobo FROM drugstore_wallets`),
			q(`SELECT COALESCE(SUM(amount),0)::bigint AS kobo FROM drugstore_wallet_transactions WHERE type = 'debit' AND order_id IS NOT NULL AND created_at > now() - interval '24 hours'`),
		]);
		const byPurpose = (purpose: string) => payments.find((row) => row.purpose === purpose);
		return {
			window: "last 24 hours",
			paymentsReceived: {
				walletFunding: { count: num(byPurpose("wallet_funding")?.n), kobo: num(byPurpose("wallet_funding")?.kobo) },
				orders: { count: num(byPurpose("order")?.n), kobo: num(byPurpose("order")?.kobo) },
			},
			ordersPaid: { count: num(orders[0]?.n), kobo: num(orders[0]?.kobo) },
			paidFromWalletKobo: num(spent[0]?.kobo),
			refunds: {
				count: refunds.reduce((sum, row) => sum + num(row.n), 0),
				kobo: refunds.reduce((sum, row) => sum + num(row.kobo), 0),
				byReason: Object.fromEntries(refunds.map((row) => [row.reason_code, { count: num(row.n), kobo: num(row.kobo) }])),
			},
			customerWallets: { count: num(wallets[0]?.wallets), owedToCustomersKobo: num(wallets[0]?.owed_kobo) },
		};
	}

	static async findings(): Promise<ReconciliationFinding[]> {
		const sequelize = ReconciliationReport.sequelize!;
		const found: ReconciliationFinding[] = [];
		for (const check of CHECKS) {
			const [{ n }] = (await sequelize.query(`SELECT count(*)::int AS n FROM (${check.rows}) c`, { type: QueryTypes.SELECT })) as any[];
			if (!n) continue;
			const sample = (await sequelize.query(`${check.rows} LIMIT 20`, { type: QueryTypes.SELECT })) as Array<Record<string, unknown>>;
			found.push({ code: check.code, severity: check.severity, title: check.title, explain: check.explain, count: n, sample });
		}
		return found;
	}

	/**
	 * Run every check and save today's report (one row per day: a second run the same day replaces the first). Read-only on money:
	 * it never changes an order, a payment or a wallet. A critical finding emails the ops address when one is configured.
	 */
	static async run(trigger: "schedule" | "manual", now: Date = new Date()): Promise<ReconciliationReport> {
		const startedAt = new Date();
		const runDate = this.today(now);
		const [totals, findings] = await Promise.all([this.totals(), this.findings()]);
		const criticalCount = findings.filter((f) => f.severity === "critical").reduce((s, f) => s + f.count, 0);
		const warningCount = findings.filter((f) => f.severity === "warning").reduce((s, f) => s + f.count, 0);
		const values = { runDate, status: findings.length ? ("issues" as const) : ("clean" as const), criticalCount, warningCount, totals, findings, trigger, startedAt, finishedAt: new Date() };

		const existing = await ReconciliationReport.findOne({ where: { runDate } });
		const report = existing ? await existing.update(values) : await ReconciliationReport.create(values);

		if (findings.length) {
			console.error(`[Reconciliation] ${runDate}: ${criticalCount} critical, ${warningCount} warning :: ${findings.map((f) => `${f.code}=${f.count}`).join(", ")}`);
			await this.alert(report).catch((error) => console.error("[Reconciliation] could not send the alert:", (error as Error).message));
		} else {
			console.log(`[Reconciliation] ${runDate}: clean`);
		}
		return report;
	}

	private static async alert(report: ReconciliationReport): Promise<void> {
		const to = applicationConfig.reconciliation?.opsAlertEmail;
		if (!to || report.criticalCount === 0) return; // warnings stay in the report; only critical findings email the team
		const lines = report.findings.map((f) => `${f.severity === "critical" ? "CRITICAL" : "warning"}: ${f.title} (${f.count})`);
		await new SendEmail().send(to, `[QuickMedic alert] Reconciliation ${report.runDate}: ${report.criticalCount} critical`, "ops-alert", {
			title: `Reconciliation found ${report.criticalCount} critical problem(s) on ${report.runDate}`,
			details: lines.join("\n") + "\n\nOpen the report in the admin panel for the affected orders and payments.",
			currentYear: new Date().getFullYear(),
		});
	}
}
