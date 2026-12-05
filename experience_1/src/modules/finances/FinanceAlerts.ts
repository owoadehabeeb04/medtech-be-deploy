import { applicationConfig } from "../../config";
import SendEmail from "../../utils/SendEmail";

const lastSent = new Map<string, number>();
const REPEAT_AFTER_MS = 60 * 60 * 1000;

/**
 * Tell the team something needs a person (a payout stuck, paid twice, or the Paga balance too low). Always logged; emailed when
 * OPS_ALERT_EMAIL is set, at most once an hour per key. Never throws: an alert failing must not break a payout.
 */
export const alertOps = async (key: string, title: string, details: string): Promise<void> => {
	console.error(`[OpsAlert] ${title} :: ${details}`);
	const to = applicationConfig.reconciliation?.opsAlertEmail;
	if (!to) return;
	const now = Date.now();
	if (now - (lastSent.get(key) || 0) < REPEAT_AFTER_MS) return;
	lastSent.set(key, now);
	try {
		await new SendEmail().send(to, `[QuickMedic alert] ${title}`, "ops-alert", { title, details, currentYear: new Date().getFullYear() });
	} catch (error) {
		console.error("[OpsAlert] could not send email:", (error as Error).message);
	}
};
