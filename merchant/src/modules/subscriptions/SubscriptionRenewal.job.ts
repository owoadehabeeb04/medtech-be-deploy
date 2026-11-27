import { Op } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { HttpException, PagaError } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { PlanTier, PaymentMethod, ScheduledChangeStatus, SubscriptionStatus, TransactionStatus, TransactionType } from "../../constants/enums";
import { Transaction } from "../transactions/Transaction.model";
import { PAGA_PROVIDER } from "../wallet/WalletFundingPaga.service";
import { alertOps } from "../../service/Payments/OpsAlert";
import { getPagaCollectClient, isPagaCheckoutConfigured } from "../../service/Payments/PagaClients";
import { Plan } from "./Plan.model";
import { Subscription } from "./Subscription.model";
import { ScheduledPlanChange } from "./ScheduledPlanChange.model";
import { MandateStatus, SubscriptionMandate } from "./SubscriptionMandate.model";
import { SubscriptionMandateService } from "./SubscriptionMandate.service";
import { CHANNEL_DIRECT_DEBIT, SubscriptionBilling } from "./SubscriptionBilling.service";
import { addDays, sameInstant } from "./SubscriptionPricing";
import { notifySubscription } from "./SubscriptionNotify";

// One number shared by every instance, so only one of them runs the job at a time
const RENEWAL_LOCK_ID = 7340113;
const BATCH = 200;
const MANDATE_CHECK_EVERY_MS = 15 * 60 * 1000;
const MANDATE_MAX_WAITING_DAYS = 10;

export interface RenewalSummary {
  reminded: number;
  charged: number;
  pastDue: number;
  expired: number;
  renewedByCharge: number;
  chargesFailed: number;
  mandatesChecked: number;
  errors: number;
}

const emptySummary = (): RenewalSummary => ({ reminded: 0, charged: 0, pastDue: 0, expired: 0, renewedByCharge: 0, chargesFailed: 0, mandatesChecked: 0, errors: 0 });

const yyyymmdd = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "");

/** Deterministic: the same subscription, period and attempt number can only ever produce this one reference. */
export const renewalReference = (subscriptionId: string, periodEnd: Date, attempt: number) =>
  `MER-REN-${subscriptionId.replace(/-/g, "").slice(0, 8)}-${yyyymmdd(periodEnd)}-${attempt}`;

// ───────────── Direct Debit charges ─────────────

/** Send a charge we have recorded. Records the moment we started BEFORE calling Paga, so a crash is never mistaken for "not sent". */
export const submitCharge = async (payment: Transaction, summary: RenewalSummary): Promise<void> => {
  const meta = (payment.metadata || {}) as Record<string, any>;
  const reference = payment.providerReference as string;
  await payment.update({ metadata: { ...meta, submitStartedAt: new Date().toISOString() } });

  try {
    const response = await getPagaCollectClient().chargeDebitMandate({
      referenceNumber: reference,
      accountReference: String(meta.accountReference),
      amountKobo: Number(payment.amount),
    });
    if (response.statusCode === "0") {
      // Accepted, not collected: the callback or the status call tells us when the money moved
      await payment.update({ metadata: { ...(payment.metadata || {}), chargeAcceptedAt: new Date().toISOString() } });
      summary.charged += 1;
      return;
    }
    await failAttempt(reference, response.statusMessage || `Paga answered ${response.statusCode}`, summary);
  } catch (error) {
    if (error instanceof PagaError && error.kind === "api" && !error.outcomeUnknown) {
      await failAttempt(reference, error.message, summary);
      return;
    }
    // Timeout or server error: the charge may or may not have been accepted. Leave it pending; the status call resolves it.
    console.error(`[Renewal] ${reference}: outcome unknown, will ask Paga:`, (error as Error).message);
  }
};

const failAttempt = async (reference: string, reason: string, summary: RenewalSummary): Promise<void> => {
  const failed = await SubscriptionBilling.markAttemptFailed(reference, reason);
  if (!failed) return;
  summary.chargesFailed += 1;
  notifySubscription("payment_failed", {
    merchantId: failed.merchantId,
    planName: failed.planName,
    amountKobo: failed.amountKobo,
    graceEndsAt: failed.graceEndsAt,
    reason: "your bank could not complete the charge",
    reference,
  });
};

/** Charges that are still waiting: send the ones never sent, ask Paga about the others, alert on any that stay stuck. */
export const resolvePendingCharges = async (now: Date, summary: RenewalSummary): Promise<void> => {
  const olderThan = new Date(now.getTime() - applicationConfig.subscriptions.chargePollMinAgeMs);
  const stuckBefore = new Date(now.getTime() - applicationConfig.subscriptions.stuckAlertHours * 3600 * 1000);
  const pending = await Transaction.findAll({
    where: {
      type: TransactionType.SUBSCRIPTION_PAYMENT,
      paymentProvider: PAGA_PROVIDER,
      status: TransactionStatus.PENDING,
      createdAt: { [Op.lt]: olderThan },
      metadata: { channel: CHANNEL_DIRECT_DEBIT },
    } as any,
    order: [["createdAt", "ASC"]],
    limit: BATCH,
  });

  for (const payment of pending) {
    const reference = payment.providerReference as string;
    try {
      const meta = (payment.metadata || {}) as Record<string, any>;
      if (!meta.submitStartedAt) {
        await submitCharge(payment, summary);
        continue;
      }
      const outcome = await SubscriptionBilling.checkCharge(payment);
      if (outcome.state === "paid") {
        await SubscriptionBilling.settle(reference, { source: "renewal_job", paidKobo: outcome.paidKobo });
        summary.renewedByCharge += 1;
      } else if (outcome.state === "failed") {
        await failAttempt(reference, outcome.reason, summary);
      } else if (payment.createdAt < stuckBefore) {
        await alertOps(`sub-charge-stuck-${reference}`, "Subscription charge stuck", `Direct Debit charge ${reference} has been pending for over ${applicationConfig.subscriptions.stuckAlertHours} hours. Check it in the Paga portal.`);
      }
    } catch (error) {
      summary.errors += 1;
      console.error(`[Renewal] charge ${reference}:`, (error as Error).message);
    }
  }
};

// ───────────── Subscriptions ─────────────

/** Move the merchant to Free (period ended unpaid, or cancelled). Idempotent: only acts if the period is still the one we saw. */
const expireSubscription = async (subscriptionId: string, periodEnd: Date, summary: RenewalSummary): Promise<void> => {
  const sequelize = Subscription.sequelize as Sequelize;
  const freePlan = await Plan.findOne({ where: { name: PlanTier.FREE } });
  if (!freePlan) throw new Error("Free plan not found");

  const done = await sequelize.transaction(async (t) => {
    const sub = await Subscription.findByPk(subscriptionId, { lock: true, transaction: t });
    if (!sub || !sameInstant(sub.currentPeriodEnd, periodEnd)) return null; // renewed or changed meanwhile
    const oldPlan = await Plan.findByPk(sub.planId, { transaction: t });

    // Anything charging right now must resolve first
    const inFlight = await Transaction.findOne({
      where: { merchantId: sub.merchantId, type: TransactionType.SUBSCRIPTION_PAYMENT, status: TransactionStatus.PENDING, metadata: { channel: CHANNEL_DIRECT_DEBIT } } as any,
      transaction: t,
    });
    if (inFlight) return null;

    await sub.update(
      { planId: freePlan.id, status: SubscriptionStatus.ACTIVE, currentPeriodStart: null, currentPeriodEnd: null, graceEndsAt: null, lastReminderKey: null, autoRenew: false, cancelledAt: null },
      { transaction: t }
    );
    await ScheduledPlanChange.update(
      { status: ScheduledChangeStatus.APPLIED, appliedAt: new Date() },
      { where: { subscriptionId: sub.id, status: ScheduledChangeStatus.PENDING }, transaction: t }
    );
    return { merchantId: sub.merchantId, subscriptionId: sub.id, oldPlanName: oldPlan?.displayName || "" };
  });

  if (!done) return;
  summary.expired += 1;
  // After the commit: stop charging the bank account, then tell the merchant
  await SubscriptionMandateService.disableForSubscription(done.subscriptionId).catch((e) => console.error("[Renewal] mandate disable failed:", (e as Error).message));
  notifySubscription("expired", { merchantId: done.merchantId, planName: done.oldPlanName });
};

/** Open a renewal attempt (recorded before anything is sent). Returns the saved payment, or null if it must not be created now. */
const createAttempt = async (subscriptionId: string, mandate: SubscriptionMandate, periodEnd: Date, now: Date): Promise<Transaction | null> => {
  const sequelize = Subscription.sequelize as Sequelize;
  return sequelize.transaction(async (t) => {
    const sub = await Subscription.findByPk(subscriptionId, { lock: true, transaction: t });
    if (!sub || !sameInstant(sub.currentPeriodEnd, periodEnd)) return null;
    if (sub.status === SubscriptionStatus.CANCELLED || !sub.autoRenew) return null;

    const attempts = await Transaction.findAll({
      where: {
        merchantId: sub.merchantId,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        paymentProvider: PAGA_PROVIDER,
        metadata: { [Op.contains]: { kind: "renewal", channel: CHANNEL_DIRECT_DEBIT, periodEnd: periodEnd.toISOString() } },
      } as any,
      order: [["createdAt", "ASC"]],
      transaction: t,
    });
    if (attempts.some((a) => a.status === TransactionStatus.PENDING || a.status === TransactionStatus.SUCCESS)) return null;
    const retryDays = applicationConfig.subscriptions.retryDaysAfterEnd;
    if (attempts.length >= 1 + retryDays.length) return null;
    const nextAllowed = attempts.length === 0 ? periodEnd : addDays(periodEnd, retryDays[attempts.length - 1]);
    if (now.getTime() < nextAllowed.getTime()) return null;

    let prepared;
    try {
      prepared = await SubscriptionBilling.prepareRenewal(sub, now, t);
    } catch (error) {
      if (error instanceof HttpException) return null;
      throw error;
    }
    if (!SubscriptionMandateService.usable(mandate, prepared.amountKobo, now)) return null;

    const number = attempts.length + 1;
    return Transaction.create(
      {
        merchantId: sub.merchantId,
        walletId: null,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        amount: prepared.amountKobo,
        status: TransactionStatus.PENDING,
        paymentMethod: PaymentMethod.BANK_TRANSFER,
        paystackReference: null,
        paymentProvider: PAGA_PROVIDER,
        providerReference: renewalReference(sub.id, periodEnd, number),
        description: `${prepared.description} (automatic, attempt ${number})`,
        metadata: { ...prepared.meta, provider: PAGA_PROVIDER, channel: CHANNEL_DIRECT_DEBIT, attempt: number, mandateId: mandate.id, accountReference: mandate.accountReference },
      } as any,
      { transaction: t }
    );
  });
};

/** Mark a subscription past_due with its grace period (once) and tell the merchant how to pay. */
const markPastDue = async (subscriptionId: string, periodEnd: Date, reason: string, summary: RenewalSummary): Promise<void> => {
  const sequelize = Subscription.sequelize as Sequelize;
  const key = `due:${yyyymmdd(periodEnd)}`;
  const info = await sequelize.transaction(async (t) => {
    const sub = await Subscription.findByPk(subscriptionId, { lock: true, transaction: t });
    if (!sub || !sameInstant(sub.currentPeriodEnd, periodEnd)) return null;
    const graceEndsAt = sub.graceEndsAt || addDays(periodEnd, applicationConfig.subscriptions.graceDays);
    const first = sub.status !== SubscriptionStatus.PAST_DUE || sub.lastReminderKey !== key;
    await sub.update({ status: SubscriptionStatus.PAST_DUE, graceEndsAt, lastReminderKey: key }, { transaction: t });
    const plan = await Plan.findByPk(sub.planId, { transaction: t });
    return { first, merchantId: sub.merchantId, planName: plan?.displayName || "", amountKobo: plan?.price || 0, graceEndsAt };
  });
  if (info && info.first) {
    summary.pastDue += 1;
    notifySubscription("payment_failed", { merchantId: info.merchantId, planName: info.planName, amountKobo: info.amountKobo, graceEndsAt: info.graceEndsAt, reason });
  }
};

const processSubscription = async (subscriptionId: string, now: Date, summary: RenewalSummary): Promise<void> => {
  const sub = await Subscription.findByPk(subscriptionId);
  if (!sub || !sub.currentPeriodEnd) return;
  const plan = await Plan.findByPk(sub.planId);
  if (!plan || plan.name === PlanTier.FREE) return;
  const periodEnd = sub.currentPeriodEnd;
  const cfg = applicationConfig.subscriptions;

  // Not due yet: remind (only people who will not be charged automatically)
  if (periodEnd.getTime() > now.getTime()) {
    if (sub.status === SubscriptionStatus.CANCELLED) return;
    const mandate = sub.autoRenew ? await SubscriptionMandateService.liveMandate(sub.id) : null;
    if (sub.autoRenew && SubscriptionMandateService.usable(mandate, plan.price, now)) return;
    const key = (periodEnd.getTime() - now.getTime() <= 24 * 3600 * 1000 ? "pre1:" : "pre3:") + yyyymmdd(periodEnd);
    if (sub.lastReminderKey === key) return;
    const change = await ScheduledPlanChange.findOne({ where: { subscriptionId: sub.id, status: ScheduledChangeStatus.PENDING } });
    if (change) {
      const to = await Plan.findByPk(change.toPlanId);
      if (!to || to.name === PlanTier.FREE) return;
    }
    await sub.update({ lastReminderKey: key });
    summary.reminded += 1;
    notifySubscription("renewal_due", { merchantId: sub.merchantId, planName: plan.displayName, amountKobo: plan.price, periodEnd });
    return;
  }

  // The period has ended
  const pendingCharge = await Transaction.findOne({
    where: { merchantId: sub.merchantId, type: TransactionType.SUBSCRIPTION_PAYMENT, status: TransactionStatus.PENDING, metadata: { channel: CHANNEL_DIRECT_DEBIT } } as any,
  });
  if (pendingCharge) return; // wait for the bank's answer first

  // Cancelled, or the merchant switched renewal off: the plan ends with the period
  if (sub.status === SubscriptionStatus.CANCELLED || !sub.autoRenew) {
    await expireSubscription(sub.id, periodEnd, summary);
    return;
  }

  // A scheduled move to Free needs no payment
  const change = await ScheduledPlanChange.findOne({ where: { subscriptionId: sub.id, status: ScheduledChangeStatus.PENDING } });
  const target = change ? await Plan.findByPk(change.toPlanId) : plan;
  if (!target) return;
  if (target.name === PlanTier.FREE) {
    await expireSubscription(sub.id, periodEnd, summary);
    return;
  }

  // Grace over: back to Free
  const graceEnd = sub.graceEndsAt || addDays(periodEnd, cfg.graceDays);
  if (now.getTime() >= graceEnd.getTime()) {
    await expireSubscription(sub.id, periodEnd, summary);
    return;
  }

  const mandate = await SubscriptionMandateService.liveMandate(sub.id);
  if (SubscriptionMandateService.usable(mandate, target.price, now)) {
    const attempt = await createAttempt(sub.id, mandate as SubscriptionMandate, periodEnd, now);
    if (attempt) await submitCharge(attempt, summary);
    else if (sub.status !== SubscriptionStatus.PAST_DUE) {
      // Not allowed to charge yet or attempts used up: nothing to do on the first day; past_due is set by a failed attempt
    }
    return;
  }

  // No usable automatic renewal: the merchant has to pay the link themselves, inside the grace period
  const why = !mandate
    ? "automatic renewal is not set up"
    : mandate.status !== MandateStatus.APPROVED
      ? "your bank has not approved automatic renewal yet"
      : "automatic renewal cannot cover this plan price";
  await markPastDue(sub.id, periodEnd, why, summary);
};

/** Keep mandates tidy: finish disabling, re-check waiting ones, and drop ones nobody ever activated. */
export const maintainMandates = async (now: Date, summary: RenewalSummary): Promise<void> => {
  const closing = await SubscriptionMandate.findAll({
    where: { status: MandateStatus.DISABLED, disableRequestedAt: { [Op.ne]: null }, disabledAt: null } as any,
    limit: BATCH,
  });
  for (const mandate of closing) {
    await SubscriptionMandateService.finishDisable(mandate).catch((e) => console.error("[Mandate] disable retry failed:", (e as Error).message));
  }

  const waiting = await SubscriptionMandate.findAll({
    where: {
      status: { [Op.in]: [MandateStatus.PENDING, MandateStatus.VERIFIED] },
      [Op.or]: [{ lastCheckedAt: null }, { lastCheckedAt: { [Op.lt]: new Date(now.getTime() - MANDATE_CHECK_EVERY_MS) } }],
    } as any,
    limit: BATCH,
  });
  for (const mandate of waiting) {
    try {
      summary.mandatesChecked += 1;
      if (now.getTime() - mandate.createdAt.getTime() > MANDATE_MAX_WAITING_DAYS * 24 * 3600 * 1000) {
        await SubscriptionMandateService.disableForSubscription(mandate.subscriptionId);
        continue;
      }
      await SubscriptionMandateService.refresh(mandate);
    } catch (error) {
      summary.errors += 1;
      console.error(`[Mandate] ${mandate.referenceNumber}:`, (error as Error).message);
    }
  }
};

/** One pass of everything the subscription system does on a schedule. Safe to run twice at once or at any time. */
export const runRenewalJob = async (now: Date = new Date()): Promise<RenewalSummary> => {
  const summary = emptySummary();
  const cfg = applicationConfig.subscriptions;

  await resolvePendingCharges(now, summary);

  const horizon = addDays(now, cfg.reminderDaysBefore);
  const due = await Subscription.findAll({
    where: {
      currentPeriodEnd: { [Op.ne]: null, [Op.lte]: horizon },
      status: { [Op.in]: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE, SubscriptionStatus.CANCELLED] },
    } as any,
    order: [["currentPeriodEnd", "ASC"]],
    limit: BATCH,
  });
  for (const sub of due) {
    try {
      await processSubscription(sub.id, now, summary);
    } catch (error) {
      summary.errors += 1;
      console.error(`[Renewal] subscription ${sub.id}:`, (error as Error).message);
    }
  }

  await maintainMandates(now, summary);
  return summary;
};

/** Run the job, but only if no other instance is already doing so. */
export const runRenewalJobOnce = async (sequelize: Sequelize, now: Date = new Date()): Promise<RenewalSummary | null> => {
  if (!isPagaCheckoutConfigured()) return null;
  return sequelize.transaction(async (t) => {
    const [rows]: any = await sequelize.query("SELECT pg_try_advisory_xact_lock(:id) AS locked", { replacements: { id: RENEWAL_LOCK_ID }, transaction: t });
    if (!rows?.[0]?.locked) return null;
    return runRenewalJob(now);
  });
};

export const scheduleRenewalJob = (sequelize: Sequelize): void => {
  const cfg = applicationConfig.subscriptions;
  if (!cfg.jobEnabled) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runRenewalJobOnce(sequelize);
      if (summary && (summary.reminded || summary.charged || summary.pastDue || summary.expired || summary.renewedByCharge || summary.chargesFailed || summary.errors)) {
        console.log("[Renewal]", summary);
      }
    } catch (error) {
      console.error("[Renewal] run failed:", (error as Error).message);
    } finally {
      running = false;
    }
  };
  setInterval(tick, cfg.jobIntervalMs).unref();
  setTimeout(tick, 30 * 1000).unref();
  console.log(`[Renewal] subscription job scheduled every ${Math.round(cfg.jobIntervalMs / 1000)}s`);
};
