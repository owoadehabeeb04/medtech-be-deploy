import { JobDefinition, JobsRuntime, startJobs } from "@medtech/utils";
import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../config";
import { runSweeperOnce } from "../modules/payments/PaymentSweeper";
import { runRenewalJobOnce } from "../modules/subscriptions/SubscriptionRenewal.job";
import { runStatusSyncWithLock } from "../modules/drugstore_orders/DrugstoreOrderStatusSync.job";
import { runReconciliationIfDue } from "../modules/reconciliation/Reconciliation.job";

let runtime: JobsRuntime | null = null;
export const getJobsRuntime = (): JobsRuntime | null => runtime;

/**
 * Every recurring background job of the merchant service. Each one is a single safe pass (the same function the old timers called, each
 * with its own database lock), so the schedule can live in BullMQ. Per-job switches are the same environment variables as before.
 */
export const merchantJobs = (sequelize: Sequelize): JobDefinition[] => {
  const jobs: JobDefinition[] = [];
  const { payments, subscriptions, reconciliation } = applicationConfig;

  if (payments.sweeperEnabled) {
    jobs.push({
      name: "payment-sweeper",
      everyMs: payments.sweeperIntervalMs,
      run: async () => {
        const summary = await runSweeperOnce(sequelize);
        if (summary && (summary.credited || summary.expired || summary.errors)) console.log("[Sweeper]", summary);
        return summary ? { checked: summary.checked, credited: summary.credited, expired: summary.expired, errors: summary.errors } : { skipped: true };
      },
    });
  }

  if (subscriptions.jobEnabled) {
    jobs.push({
      name: "subscription-renewal",
      everyMs: subscriptions.jobIntervalMs,
      run: async () => {
        const summary = await runRenewalJobOnce(sequelize);
        if (summary && (summary.reminded || summary.charged || summary.pastDue || summary.expired || summary.renewedByCharge || summary.chargesFailed || summary.errors)) {
          console.log("[Renewal]", summary);
        }
        return summary ? { ...summary } : { skipped: true };
      },
    });
  }

  if (process.env.DRUGSTORE_STATUS_SYNC_ENABLED !== "false") {
    jobs.push({
      name: "order-status-sync",
      everyMs: (Number(process.env.DRUGSTORE_STATUS_SYNC_INTERVAL_SECONDS) || 60) * 1000,
      run: async () => {
        const summary = await runStatusSyncWithLock(sequelize);
        if (summary && (summary.sent || summary.failed || summary.gaveUp)) console.log("[StatusSync]", summary);
        return summary ? { ...summary } : { skipped: true };
      },
    });
  }

  if (reconciliation.enabled) {
    jobs.push({
      name: "daily-reconciliation",
      everyMs: reconciliation.checkIntervalMs,
      run: async () => {
        const report = await runReconciliationIfDue(sequelize);
        return report ? { ran: true, status: report.status, critical: report.criticalCount, warnings: report.warningCount } : { ran: false };
      },
    });
  }

  return jobs;
};

/** Start the jobs in the background: the server does not wait for Redis. */
export const startMerchantJobs = async (sequelize: Sequelize): Promise<JobsRuntime> => {
  const { jobs } = applicationConfig;
  runtime = await startJobs({ service: "merchant", redis: jobs.redis, prefix: jobs.prefix, enabled: jobs.enabled, jobs: merchantJobs(sequelize) });
  return runtime;
};
