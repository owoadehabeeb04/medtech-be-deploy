import { QueryTypes } from "sequelize";
import { alertOps } from "../../service/Payments/OpsAlert";
import { ReconciliationFinding, ReconciliationReport } from "./ReconciliationReport.model";

type Check = { code: string; severity: "critical" | "warning"; title: string; explain: string; rows: string };

// Every check is a plain read-only SELECT that returns the rows that are WRONG. No rows means the check passes.
// Money: wallets, transactions (amount) and unmatched payments are kobo; merchant_drugstore_orders.total_amount is naira.
//
// Deliberately NOT here: "wallet balance equals the sum of its transactions". Merchant wallet movements include withdrawal fees and
// reversals of failed withdrawals that are not one-to-one with transaction rows, so that check would raise false alarms.
export const CHECKS: Check[] = [
  {
    code: "wallet_negative",
    severity: "critical",
    title: "A merchant wallet has a negative balance",
    explain: "A merchant wallet is below zero, which should be impossible.",
    rows: `SELECT id AS wallet_id, merchant_id, balance AS balance_kobo FROM wallets WHERE balance < 0`,
  },
  {
    code: "transaction_pending_overdue",
    severity: "warning",
    title: "A payment or withdrawal has been pending too long",
    explain: "Wallet funding and subscription payments pending over 24 hours, or withdrawals (wallet debits) pending over 6 hours. The sweeper or Paga's notification should have resolved them.",
    rows: `SELECT id, merchant_id, type, amount AS amount_kobo, payment_method, provider_reference, created_at FROM transactions
      WHERE status = 'pending' AND ((type = 'wallet_debit' AND created_at < now() - interval '6 hours') OR (type <> 'wallet_debit' AND created_at < now() - interval '24 hours'))`,
  },
  {
    code: "unmatched_payment_open",
    severity: "warning",
    title: "Money received that nobody has resolved",
    explain: "Paga reported a payment we could not match (unknown reference or a different amount). Someone must resolve it.",
    rows: `SELECT id, reference, amount_kobo, reason, created_at FROM unmatched_payments WHERE resolved_at IS NULL`,
  },
  {
    code: "webhook_failed",
    severity: "warning",
    title: "Paga notifications failed to process",
    explain: "A Paga notification failed in the last 24 hours, or has been 'received' but not processed for over an hour.",
    rows: `SELECT id, reference, status, error, created_at FROM payment_webhook_events
      WHERE (status = 'failed' AND created_at > now() - interval '24 hours') OR (status = 'received' AND signature_valid = true AND created_at < now() - interval '1 hour')`,
  },
  {
    code: "subscription_stuck",
    severity: "critical",
    title: "A paid subscription is overdue and was not moved on",
    explain: "The billing period (or the grace period) ended more than a day ago, but the subscription is still on a paid plan. The renewal job may not be running.",
    rows: `SELECT s.id AS subscription_id, s.merchant_id, s.status, p.name AS plan, s.current_period_end, s.grace_ends_at FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE p.price > 0 AND ((s.status = 'past_due' AND s.grace_ends_at < now() - interval '1 day') OR (s.status IN ('active','cancelled') AND s.current_period_end < now() - interval '1 day'))`,
  },
  {
    code: "order_status_unsent",
    severity: "warning",
    title: "An order status change has not reached the customer's service",
    explain: "A status change (cancelled, delivered...) has been waiting to be re-sent for over an hour.",
    rows: `SELECT id AS order_id, source_order_id, delivery_status, metadata->'statusSync'->>'since' AS waiting_since, metadata->'statusSync'->>'lastError' AS last_error FROM merchant_drugstore_orders
      WHERE is_instore_sales = false AND metadata->'statusSync'->>'pending' = 'true' AND (metadata->'statusSync'->>'since')::timestamptz < now() - interval '1 hour'`,
  },
  {
    code: "order_status_gave_up",
    severity: "critical",
    title: "An order status change could not be delivered at all",
    explain: "The customer's service refused this status change for good (or it failed for a day). The customer's side may be wrong, for example a paid cancelled order not refunded.",
    rows: `SELECT id AS order_id, source_order_id, delivery_status, metadata->'statusSync'->>'lastError' AS last_error FROM merchant_drugstore_orders
      WHERE is_instore_sales = false AND metadata->'statusSync'->>'failedPermanently' = 'true'`,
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
    const [moves, orders, cancelled, wallets, subs] = await Promise.all([
      q(`SELECT type, count(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS kobo FROM transactions WHERE status = 'success' AND updated_at > now() - interval '24 hours' GROUP BY type`),
      q(`SELECT count(*)::int AS n, COALESCE(SUM(ROUND(total_amount*100)),0)::bigint AS kobo FROM merchant_drugstore_orders WHERE is_instore_sales = false AND payment_status = 'paid' AND delivery_status <> 'cancelled' AND payment_verified_at > now() - interval '24 hours'`),
      q(`SELECT count(*)::int AS n, COALESCE(SUM(ROUND(total_amount*100)),0)::bigint AS kobo FROM merchant_drugstore_orders WHERE is_instore_sales = false AND payment_status = 'paid' AND delivery_status = 'cancelled' AND updated_at > now() - interval '24 hours'`),
      q(`SELECT count(*)::int AS wallets, COALESCE(SUM(balance),0)::bigint AS held_kobo FROM wallets`),
      q(`SELECT count(*)::int AS paid_plans FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE p.price > 0 AND s.status IN ('active','past_due')`),
    ]);
    const by = (type: string) => moves.find((row) => row.type === type);
    return {
      window: "last 24 hours",
      walletFunding: { count: num(by("wallet_funding")?.n), kobo: num(by("wallet_funding")?.kobo) },
      subscriptionPayments: { count: num(by("subscription_payment")?.n), kobo: num(by("subscription_payment")?.kobo) },
      walletDebits: { count: num(by("wallet_debit")?.n), kobo: num(by("wallet_debit")?.kobo) },
      onlineOrdersPaid: { count: num(orders[0]?.n), kobo: num(orders[0]?.kobo) },
      onlineOrdersCancelledAfterPayment: { count: num(cancelled[0]?.n), kobo: num(cancelled[0]?.kobo) },
      merchantWallets: { count: num(wallets[0]?.wallets), heldKobo: num(wallets[0]?.held_kobo) },
      paidSubscriptions: num(subs[0]?.paid_plans),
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
   * Run every check and save today's report (one row per day; a second run the same day replaces the first). Read-only on money: it never
   * changes an order, a payment or a wallet. A critical finding emails the ops address when one is configured.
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
      if (criticalCount > 0) {
        // Warnings stay in the report; only critical findings email the team (alertOps repeats at most once an hour)
        await alertOps(
          "reconciliation",
          `Reconciliation ${runDate}: ${criticalCount} critical problem(s)`,
          findings.map((f) => `${f.severity === "critical" ? "CRITICAL" : "warning"}: ${f.title} (${f.count})`).join("\n") + "\n\nOpen the report in the admin panel for the affected records."
        );
      }
    } else {
      console.log(`[Reconciliation] ${runDate}: clean`);
    }
    return report;
  }
}
