import { JobDefinition, JobsRuntime, startJobs } from "@medtech/utils";
import { Sequelize } from "sequelize-typescript";
import { applicationConfig } from "../config";
import { runSweeperOnce } from "../modules/payments/PaymentSweeper";
import { runReconciliationIfDue } from "../modules/payments/Reconciliation.job";
import { DoctorDirectoryService } from "../modules/consultants/DoctorDirectory.service";
import { declineUnansweredRequests, expireStaleHolds } from "../modules/appointment/AppointmentJobs";
import { sendPendingAppointmentEmails } from "../modules/appointment/AppointmentNotifier";
import { releaseEarnings, runPayoutSweeperOnce } from "../modules/finances/FinanceJobs";
import { AttachmentsService } from "../modules/messaging/Attachments.service";
import { createConsultationReminders, sendPendingDoctorPushes } from "../modules/notifications/DoctorPush.service";
import { sendPendingPatientPushes } from "../modules/notifications/PatientPush.service";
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
			everyMs: merchantIntegration?.syncWorker?.pollIntervalMs || 30000,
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

	// Consultations: unpaid holds, requests the consultant never answered, and the emails that tell people about both
	jobs.push(
		{ name: "appointment-holds", everyMs: 60 * 1000, run: async () => ({ expired: await expireStaleHolds() }) },
		{ name: "appointment-request-timeout", everyMs: 2 * 60 * 1000, run: async () => ({ ...(await declineUnansweredRequests()) }) },
		{ name: "appointment-notifier", everyMs: 60 * 1000, run: async () => ({ ...(await sendPendingAppointmentEmails()) }) }
	);

	// Doctor money: earnings leave their hold period, and payouts that were reserved but never confirmed get resolved
	jobs.push(
		{ name: "doctor-earnings-release", everyMs: 5 * 60 * 1000, run: async () => ({ ...(await releaseEarnings()) }) },
		{ name: "payout-sweeper", everyMs: 60 * 1000, run: async () => ({ ...((await runPayoutSweeperOnce(sequelize)) || { skipped: true }) }) }
	);

	// Doctor notifications: the 15 and 5 minute reminders, and the phone pushes for everything waiting in the bell
	jobs.push(
		{ name: "appointment-reminders", everyMs: 60 * 1000, run: async () => ({ ...(await createConsultationReminders()) }) },
		{ name: "chat-attachment-cleanup", everyMs: 60 * 60 * 1000, run: async () => ({ removed: await AttachmentsService.purgeUnsent() }) },
		{ name: "doctor-push", everyMs: 30 * 1000, run: async () => ({ ...(await sendPendingDoctorPushes()) }) },
		{ name: "patient-push", everyMs: 30 * 1000, run: async () => ({ ...(await sendPendingPatientPushes()) }) }
	);

	// Safety net for the consultant list: rebuilds every doctor's row, so nothing stays wrong for long even if a refresh was missed
	jobs.push({
		name: "doctor-directory-rebuild",
		everyMs: 15 * 60 * 1000,
		run: async () => ({ rows: await DoctorDirectoryService.refreshAll() }),
	});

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
