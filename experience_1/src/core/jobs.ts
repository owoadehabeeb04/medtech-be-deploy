import { JobDefinition, JobsRuntime, startJobs } from "@medtech/utils";
import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../config";
import { runSweeperOnce } from "../modules/payments/PaymentSweeper";
import { runReconciliationIfDue } from "../modules/payments/Reconciliation.job";
import { DrugstoreService } from "../modules/drugstore/Drugstore.service";

let runtime: JobsRuntime | null = null;
export const getJobsRuntime = (): JobsRuntime | null => runtime;

/**
 * Every recurring background job of the customer service. Each one is a single safe pass (the same function the old timers called, each
 * with its own database lock or row claim), so the schedule can live in BullMQ. Per-job switches are the same environment variables as before.
 */
export const experienceJobs = (sequelize: Sequelize): JobDefinition[] => {
	const jobs: JobDefinition[] = [];
	const { payments, reconciliation, merchantIntegration } = applicationConfig;

	if (payments?.sweeperEnabled) {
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

	if (merchantIntegration?.syncWorker?.enabled !== false) {
		jobs.push({
			name: "order-sync",
			everyMs: merchantIntegration?.syncWorker?.pollIntervalMs || 15000,
			run: async () => {
				// Sends paid orders to the pharmacies (each event is claimed one at a time, so overlapping runs cannot send an order twice)
				await DrugstoreService.processPendingSyncEvents();
				return { ok: true };
			},
		});
	}

	if (reconciliation?.enabled) {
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
export const startExperienceJobs = async (sequelize: Sequelize): Promise<JobsRuntime> => {
	const { redis, jobs } = applicationConfig;
	runtime = await startJobs({
		service: "experience_1",
		redis: { url: redis.url, host: redis.host, port: redis.port, password: redis.password },
		prefix: jobs?.prefix,
		enabled: jobs?.enabled,
		jobs: experienceJobs(sequelize),
	});
	return runtime;
};
