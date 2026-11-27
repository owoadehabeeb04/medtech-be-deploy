import { Op, Transaction as DbTransaction } from "sequelize";
import { v4 as uuidv4 } from "uuid";
import { HttpException, buildCheckoutLink } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { PlanTier, PaymentMethod, ScheduledChangeStatus, SubscriptionStatus, TransactionStatus, TransactionType } from "../../constants/enums";
import { Merchant } from "../merchant/Merchant.model";
import { Transaction } from "../transactions/Transaction.model";
import { Wallet } from "../wallet/Wallet.model";
import { WalletService } from "../wallet/Wallet.service";
import { WalletFundingPaga, PAGA_PROVIDER, toUnavailable } from "../wallet/WalletFundingPaga.service";
import { resolveChargeUrl } from "../payments/returnUrl";
import { getPagaCheckoutConfig, getPagaCollectClient } from "../../service/Payments/PagaClients";
import { Plan } from "./Plan.model";
import { Subscription } from "./Subscription.model";
import { ScheduledPlanChange } from "./ScheduledPlanChange.model";
import { addDays, quoteUpgrade, sameInstant } from "./SubscriptionPricing";
import { notifySubscription } from "./SubscriptionNotify";

export type BillingKind = "subscribe" | "upgrade" | "renewal";

const PLAN_ORDER: Record<string, number> = {
  [PlanTier.FREE]: 0,
  [PlanTier.BRONZE]: 1,
  [PlanTier.SILVER]: 2,
  [PlanTier.GOLD]: 3,
};

const WEBHOOK_PATH = "/api/v1/merchant/payments/paga/webhook";
const PENDING_REUSE_MS = 30 * 60 * 1000;

export const CHANNEL_DIRECT_DEBIT = "direct_debit";

export interface PreparedPayment {
  kind: BillingKind;
  currentPlan: Plan;
  targetPlan: Plan;
  amountKobo: number;
  /** Everything settlement needs later, stored with the pending payment: the amount is never taken from the request. */
  meta: Record<string, any>;
  description: string;
}

export interface SettleResult {
  outcome: "applied" | "already_settled" | "wallet_credit";
  kind: BillingKind;
  amountKobo: number;
  planName: string;
  periodEnd: Date | null;
  walletBalanceKobo: number | null;
}

const newRef = (prefix: string) => `${prefix}${uuidv4().replace(/-/g, "").substring(0, 20)}`;

export class SubscriptionBilling {
  static newCheckoutReference(): string {
    return newRef("MER-SUB-");
  }

  /** Work out what a plan change costs and what must be true for it, from the subscription as it is right now. */
  static async prepare(
    subscription: Subscription,
    currentPlan: Plan,
    targetPlan: Plan | null,
    now: Date,
    dbTransaction?: DbTransaction
  ): Promise<PreparedPayment> {
    if (!targetPlan || !targetPlan.isActive) {
      throw new HttpException(404, "The selected plan is not available. Please choose a different plan.");
    }
    if (targetPlan.name === PlanTier.FREE) {
      throw new HttpException(400, "You are already on the Free plan.");
    }

    await this.assertNoChargeInFlight(subscription.merchantId, dbTransaction);

    if (currentPlan.name === PlanTier.FREE) {
      return {
        kind: "subscribe",
        currentPlan,
        targetPlan,
        amountKobo: targetPlan.price,
        meta: { kind: "subscribe", planId: targetPlan.id, fromPlanId: currentPlan.id },
        description: `Subscription to ${targetPlan.displayName} plan`,
      };
    }

    const currentOrder = PLAN_ORDER[currentPlan.name] ?? -1;
    const newOrder = PLAN_ORDER[targetPlan.name] ?? -1;
    if (newOrder <= currentOrder) {
      throw new HttpException(
        400,
        `You cannot upgrade to ${targetPlan.displayName} — it is the same tier or lower than your current ${currentPlan.displayName} plan. Use the downgrade option instead.`
      );
    }
    if (!subscription.currentPeriodStart || !subscription.currentPeriodEnd) {
      throw new HttpException(400, "Your billing period could not be found. Please contact support.");
    }
    if (subscription.currentPeriodEnd.getTime() <= now.getTime()) {
      throw new HttpException(400, "Your current billing period has ended. Please renew your plan first, then upgrade.");
    }
    if (subscription.currentPeriodStart.getTime() > now.getTime()) {
      throw new HttpException(400, "Your next billing period is already paid. You can upgrade once it starts.");
    }

    const quote = quoteUpgrade({
      currentPriceKobo: currentPlan.price,
      newPriceKobo: targetPlan.price,
      periodStart: subscription.currentPeriodStart,
      periodEnd: subscription.currentPeriodEnd,
      now,
    });
    return {
      kind: "upgrade",
      currentPlan,
      targetPlan,
      amountKobo: quote.amountKobo,
      meta: {
        kind: "upgrade",
        planId: targetPlan.id,
        fromPlanId: currentPlan.id,
        quotedPeriodEnd: subscription.currentPeriodEnd.toISOString(),
        remainingDays: quote.remainingDays,
      },
      description: `Upgrade from ${currentPlan.displayName} to ${targetPlan.displayName}`,
    };
  }

  /** A renewal charge to the merchant's bank is in flight: paying or changing the plan now could double charge. */
  private static async assertNoChargeInFlight(merchantId: string, dbTransaction?: DbTransaction): Promise<void> {
    const inFlight = await Transaction.findOne({
      where: {
        merchantId,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        status: TransactionStatus.PENDING,
        metadata: { channel: CHANNEL_DIRECT_DEBIT },
      } as any,
      transaction: dbTransaction,
    });
    if (inFlight) {
      throw new HttpException(409, "Your renewal is being processed by your bank. Please try again in a few minutes.");
    }
  }

  /** What an upgrade would cost right now (for the app to show before the merchant pays). Nothing is saved. */
  static async quote(merchantId: string, planId: string) {
    const subscription = await Subscription.findOne({ where: { merchantId } });
    if (!subscription) throw new HttpException(404, "No subscription found. Please complete your registration first.");
    const currentPlan = await Plan.findByPk(subscription.planId);
    if (!currentPlan) throw new HttpException(500, "System error: plan not found. Please contact support.");
    const targetPlan = await Plan.findByPk(planId);
    const prepared = await this.prepare(subscription, currentPlan, targetPlan, new Date());
    return {
      kind: prepared.kind,
      currentPlan: currentPlan.displayName,
      newPlan: prepared.targetPlan.displayName,
      amount: prepared.amountKobo,
      amountInNaira: prepared.amountKobo / 100,
      fullPrice: prepared.targetPlan.price,
      fullPriceInNaira: prepared.targetPlan.price / 100,
      renewalDate: prepared.kind === "upgrade" ? subscription.currentPeriodEnd : null,
      remainingDays: prepared.meta.remainingDays ?? null,
    };
  }

  // ───────────── Paying ─────────────

  /** Pay from the wallet: debit and plan change in ONE database transaction, with the subscription row locked. */
  static async payFromWallet(merchantId: string, planId: string, endpoint: "subscribe" | "upgrade") {
    const sequelize = Wallet.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");
    const now = new Date();

    const result = await sequelize.transaction(async (t) => {
      const subscription = await Subscription.findOne({ where: { merchantId }, lock: true, transaction: t });
      if (!subscription) throw new HttpException(404, "No subscription found. Please complete your registration first.");
      const currentPlan = await Plan.findByPk(subscription.planId, { transaction: t });
      if (!currentPlan) throw new HttpException(500, "System error: plan not found. Please contact support.");
      if (endpoint === "subscribe" && currentPlan.name !== PlanTier.FREE) {
        throw new HttpException(400, "You are already on a paid plan. Use the upgrade option to change your plan.");
      }
      const targetPlan = await Plan.findByPk(planId, { transaction: t });
      const prepared = await this.prepare(subscription, currentPlan, targetPlan, now, t);

      const wallet = await Wallet.findOne({ where: { merchantId }, lock: true, transaction: t });
      if (!wallet) throw new HttpException(404, "Wallet not found. Please contact support.");

      if (prepared.amountKobo > 0) {
        if (wallet.balance < prepared.amountKobo) {
          const shortfall = (prepared.amountKobo - wallet.balance) / 100;
          throw new HttpException(
            400,
            `Insufficient wallet balance. You need ₦${shortfall.toLocaleString()} more to pay ₦${(prepared.amountKobo / 100).toLocaleString()} for the ${prepared.targetPlan.displayName} plan. Please fund your wallet first.`
          );
        }
        await wallet.update({ balance: wallet.balance - prepared.amountKobo }, { transaction: t });
        await Transaction.create(
          {
            merchantId,
            walletId: wallet.id,
            type: TransactionType.WALLET_DEBIT,
            amount: prepared.amountKobo,
            status: TransactionStatus.SUCCESS,
            paymentMethod: PaymentMethod.WALLET,
            paymentProvider: "wallet",
            providerReference: newRef("MER-SUBW-"),
            description: `${prepared.description} (wallet)`,
            metadata: { ...prepared.meta, channel: "wallet", appliedAs: "plan_change" },
          } as any,
          { transaction: t }
        );
      }

      const periodEnd = await this.applyPlan(subscription, prepared.kind, prepared.meta, now, t);
      return { prepared, periodEnd, walletBalance: wallet.balance };
    });

    notifySubscription(result.prepared.kind === "renewal" ? "renewed" : "upgraded", {
      merchantId,
      planName: result.prepared.targetPlan.displayName,
      amountKobo: result.prepared.amountKobo,
      periodEnd: result.periodEnd,
    });

    return {
      message:
        result.prepared.kind === "upgrade"
          ? `You're now on the ${result.prepared.targetPlan.displayName} plan! ₦${(result.prepared.amountKobo / 100).toLocaleString()} (the price difference for your remaining days) was deducted from your wallet. Your renewal date is unchanged.`
          : `You're now on the ${result.prepared.targetPlan.displayName} plan! ₦${(result.prepared.amountKobo / 100).toLocaleString()} has been deducted from your wallet.`,
      subscription: {
        plan: result.prepared.targetPlan.displayName,
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: result.periodEnd,
      },
      amount: result.prepared.amountKobo,
      amountInNaira: result.prepared.amountKobo / 100,
      walletBalance: result.walletBalance,
      walletBalanceInNaira: result.walletBalance / 100,
    };
  }

  /** Pay the renewal that is due from the wallet: debit and new period in ONE locked database transaction. */
  static async renewFromWallet(merchantId: string) {
    const sequelize = Wallet.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");
    const now = new Date();

    const result = await sequelize.transaction(async (t) => {
      const subscription = await Subscription.findOne({ where: { merchantId }, lock: true, transaction: t });
      if (!subscription) throw new HttpException(404, "No subscription found.");
      const prepared = await this.prepareRenewal(subscription, now, t);

      const wallet = await Wallet.findOne({ where: { merchantId }, lock: true, transaction: t });
      if (!wallet) throw new HttpException(404, "Wallet not found. Please contact support.");
      if (wallet.balance < prepared.amountKobo) {
        const shortfall = (prepared.amountKobo - wallet.balance) / 100;
        throw new HttpException(400, `Insufficient wallet balance. You need ₦${shortfall.toLocaleString()} more to renew. Please fund your wallet first.`);
      }
      await wallet.update({ balance: wallet.balance - prepared.amountKobo }, { transaction: t });
      await Transaction.create(
        {
          merchantId,
          walletId: wallet.id,
          type: TransactionType.WALLET_DEBIT,
          amount: prepared.amountKobo,
          status: TransactionStatus.SUCCESS,
          paymentMethod: PaymentMethod.WALLET,
          paymentProvider: "wallet",
          providerReference: newRef("MER-SUBW-"),
          description: `${prepared.description} (wallet)`,
          metadata: { ...prepared.meta, channel: "wallet", appliedAs: "plan_change" },
        } as any,
        { transaction: t }
      );
      const periodEnd = await this.applyPlan(subscription, "renewal", prepared.meta, now, t);
      return { prepared, periodEnd, walletBalance: wallet.balance };
    });

    notifySubscription("renewed", { merchantId, planName: result.prepared.targetPlan.displayName, amountKobo: result.prepared.amountKobo, periodEnd: result.periodEnd });
    return {
      message: `Your ${result.prepared.targetPlan.displayName} plan is renewed until ${result.periodEnd.toISOString().split("T")[0]}. ₦${(result.prepared.amountKobo / 100).toLocaleString()} was deducted from your wallet.`,
      subscription: { plan: result.prepared.targetPlan.displayName, status: SubscriptionStatus.ACTIVE, currentPeriodEnd: result.periodEnd },
      amount: result.prepared.amountKobo,
      amountInNaira: result.prepared.amountKobo / 100,
      walletBalance: result.walletBalance,
      walletBalanceInNaira: result.walletBalance / 100,
    };
  }

  /**
   * Start a card or bank-transfer payment on Paga Checkout. The pending payment (with the amount we worked out) is
   * saved BEFORE the link exists, so a payment can never be made that we have no record of.
   */
  static async startCheckout(
    merchantId: string,
    planId: string,
    method: string,
    endpoint: "subscribe" | "upgrade",
    requestedReturnUrl?: string
  ) {
    let config;
    try {
      config = getPagaCheckoutConfig();
    } catch (error) {
      throw toUnavailable(error);
    }

    const merchant = await Merchant.findByPk(merchantId);
    if (!merchant) throw new HttpException(404, "Merchant account not found.");
    const subscription = await Subscription.findOne({ where: { merchantId } });
    if (!subscription) throw new HttpException(404, "No subscription found. Please complete your registration first.");
    const currentPlan = await Plan.findByPk(subscription.planId);
    if (!currentPlan) throw new HttpException(500, "System error: plan not found. Please contact support.");
    if (endpoint === "subscribe" && currentPlan.name !== PlanTier.FREE) {
      throw new HttpException(400, "You are already on a paid plan. Use the upgrade option to change your plan.");
    }
    const targetPlan = await Plan.findByPk(planId);
    const prepared = await this.prepare(subscription, currentPlan, targetPlan, new Date());

    // Nothing to pay (an upgrade on the very last moment of a period): apply it directly
    if (prepared.amountKobo === 0) return this.payFromWallet(merchantId, planId, endpoint);

    const returnUrl = resolveChargeUrl(requestedReturnUrl);

    // A double tap must not create a second payment: reuse a recent identical pending one
    const reusable = await Transaction.findOne({
      where: {
        merchantId,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        status: TransactionStatus.PENDING,
        paymentProvider: PAGA_PROVIDER,
        paymentMethod: method,
        amount: prepared.amountKobo,
        createdAt: { [Op.gt]: new Date(Date.now() - PENDING_REUSE_MS) },
        metadata: { [Op.contains]: { kind: prepared.kind, planId: prepared.targetPlan.id, ...(prepared.meta.quotedPeriodEnd ? { quotedPeriodEnd: prepared.meta.quotedPeriodEnd } : {}) } },
      } as any,
      order: [["createdAt", "DESC"]],
    });

    let reference: string;
    if (reusable && reusable.providerReference) {
      reference = reusable.providerReference;
    } else {
      reference = this.newCheckoutReference();
      await Transaction.create({
        merchantId,
        walletId: null,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        amount: prepared.amountKobo,
        status: TransactionStatus.PENDING,
        paymentMethod: method,
        paystackReference: null,
        paymentProvider: PAGA_PROVIDER,
        providerReference: reference,
        description: prepared.description,
        metadata: { ...prepared.meta, provider: PAGA_PROVIDER, channel: "checkout" },
      } as any);
    }

    const authorizationUrl = buildCheckoutLink(config, {
      amountKobo: prepared.amountKobo,
      email: merchant.email,
      paymentReference: reference,
      chargeUrl: returnUrl,
      callbackUrl: applicationConfig.payments.publicBaseUrl + WEBHOOK_PATH,
      fundingSources: [method === PaymentMethod.BANK_TRANSFER ? "TRANSFER" : "CARD"],
    });

    return {
      authorizationUrl,
      redirectUrl: authorizationUrl,
      returnUrl,
      accessCode: null as string | null,
      reference,
      amount: prepared.amountKobo,
      amountInNaira: prepared.amountKobo / 100,
      kind: prepared.kind,
      currentPlan: currentPlan.displayName,
      newPlan: prepared.targetPlan.displayName,
      provider: PAGA_PROVIDER,
    };
  }

  /**
   * Pay-link for the renewal that is due (or about to be): used when there is no automatic renewal, or it failed.
   * The plan renewed is the one a pending downgrade points to, if any (never a free period at a lower price).
   */
  static async startRenewalCheckout(merchantId: string, method: string, requestedReturnUrl?: string) {
    let config;
    try {
      config = getPagaCheckoutConfig();
    } catch (error) {
      throw toUnavailable(error);
    }
    const merchant = await Merchant.findByPk(merchantId);
    if (!merchant) throw new HttpException(404, "Merchant account not found.");
    const subscription = await Subscription.findOne({ where: { merchantId } });
    if (!subscription) throw new HttpException(404, "No subscription found.");
    const now = new Date();
    const prepared = await this.prepareRenewal(subscription, now);

    const returnUrl = resolveChargeUrl(requestedReturnUrl);
    const reusable = await Transaction.findOne({
      where: {
        merchantId,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        status: TransactionStatus.PENDING,
        paymentProvider: PAGA_PROVIDER,
        paymentMethod: method,
        amount: prepared.amountKobo,
        createdAt: { [Op.gt]: new Date(Date.now() - PENDING_REUSE_MS) },
        metadata: { [Op.contains]: { kind: "renewal", channel: "checkout", periodEnd: prepared.meta.periodEnd } },
      } as any,
      order: [["createdAt", "DESC"]],
    });

    let reference: string;
    if (reusable && reusable.providerReference) {
      reference = reusable.providerReference;
    } else {
      reference = this.newCheckoutReference();
      await Transaction.create({
        merchantId,
        walletId: null,
        type: TransactionType.SUBSCRIPTION_PAYMENT,
        amount: prepared.amountKobo,
        status: TransactionStatus.PENDING,
        paymentMethod: method,
        paystackReference: null,
        paymentProvider: PAGA_PROVIDER,
        providerReference: reference,
        description: prepared.description,
        metadata: { ...prepared.meta, provider: PAGA_PROVIDER, channel: "checkout" },
      } as any);
    }

    const authorizationUrl = buildCheckoutLink(config, {
      amountKobo: prepared.amountKobo,
      email: merchant.email,
      paymentReference: reference,
      chargeUrl: returnUrl,
      callbackUrl: applicationConfig.payments.publicBaseUrl + WEBHOOK_PATH,
      fundingSources: [method === PaymentMethod.BANK_TRANSFER ? "TRANSFER" : "CARD"],
    });
    return {
      authorizationUrl,
      redirectUrl: authorizationUrl,
      returnUrl,
      reference,
      amount: prepared.amountKobo,
      amountInNaira: prepared.amountKobo / 100,
      kind: "renewal" as const,
      newPlan: prepared.targetPlan.displayName,
      provider: PAGA_PROVIDER,
    };
  }

  /** Details of the renewal that the subscription is due for. Shared by the pay-link and the automatic job. */
  static async prepareRenewal(subscription: Subscription, now: Date, dbTransaction?: DbTransaction): Promise<PreparedPayment> {
    if (!subscription.currentPeriodEnd) {
      throw new HttpException(400, "You are on the Free plan. There is nothing to renew.");
    }
    const currentPlan = await Plan.findByPk(subscription.planId, { transaction: dbTransaction });
    if (!currentPlan || currentPlan.name === PlanTier.FREE) {
      throw new HttpException(400, "You are on the Free plan. There is nothing to renew.");
    }
    await this.assertNoChargeInFlight(subscription.merchantId, dbTransaction);
    const periodEnd = subscription.currentPeriodEnd;
    const windowStart = addDays(periodEnd, -applicationConfig.subscriptions.reminderDaysBefore);
    const graceEnd = subscription.graceEndsAt || addDays(periodEnd, applicationConfig.subscriptions.graceDays);
    if (now.getTime() < windowStart.getTime()) {
      throw new HttpException(400, `Renewal opens ${applicationConfig.subscriptions.reminderDaysBefore} days before your plan ends (${periodEnd.toISOString().split("T")[0]}).`);
    }
    if (now.getTime() > graceEnd.getTime()) {
      throw new HttpException(400, "Your plan has already ended. Please subscribe again.");
    }

    const change = await ScheduledPlanChange.findOne({
      where: { subscriptionId: subscription.id, status: ScheduledChangeStatus.PENDING },
      transaction: dbTransaction,
    });
    let targetPlan = currentPlan;
    if (change) {
      const to = await Plan.findByPk(change.toPlanId, { transaction: dbTransaction });
      if (!to) throw new HttpException(500, "System error: plan not found. Please contact support.");
      if (to.name === PlanTier.FREE) {
        throw new HttpException(400, "Your plan is set to end and move to Free. To keep it, cancel the scheduled change first.");
      }
      if (now.getTime() < periodEnd.getTime()) {
        throw new HttpException(400, `Your plan changes to ${to.displayName} on ${periodEnd.toISOString().split("T")[0]}. You can pay for it from that day.`);
      }
      targetPlan = to;
    }

    return {
      kind: "renewal",
      currentPlan,
      targetPlan,
      amountKobo: targetPlan.price,
      meta: {
        kind: "renewal",
        planId: targetPlan.id,
        fromPlanId: currentPlan.id,
        periodEnd: periodEnd.toISOString(),
        ...(change ? { scheduledChangeId: change.id } : {}),
      },
      description: `Renewal of ${targetPlan.displayName} plan`,
    };
  }

  // ───────────── Settling ─────────────

  private static isEligible(subscription: Subscription, kind: BillingKind, meta: Record<string, any>): boolean {
    if (subscription.planId !== meta.fromPlanId) return false;
    if (kind === "subscribe") return !subscription.currentPeriodEnd;
    if (kind === "upgrade") return sameInstant(subscription.currentPeriodEnd, meta.quotedPeriodEnd);
    return sameInstant(subscription.currentPeriodEnd, meta.periodEnd);
  }

  /** Change the plan and billing period. The caller holds the subscription row lock and is inside a database transaction. */
  static async applyPlan(subscription: Subscription, kind: BillingKind, meta: Record<string, any>, now: Date, t: DbTransaction): Promise<Date> {
    const plan = await Plan.findByPk(meta.planId, { transaction: t });
    if (!plan) throw new HttpException(500, "System error: plan not found. Please contact support.");
    const periodDays = applicationConfig.subscriptions.periodDays;

    let start: Date;
    let end: Date;
    if (kind === "subscribe") {
      start = now;
      end = addDays(now, periodDays);
    } else if (kind === "upgrade") {
      // The renewal date stays: the merchant paid the difference for the days they have left
      start = subscription.currentPeriodStart;
      end = subscription.currentPeriodEnd;
    } else {
      // Paid before the end: the new period starts where the old one ends, so no days are lost
      const base = subscription.currentPeriodEnd && subscription.currentPeriodEnd.getTime() > now.getTime() ? subscription.currentPeriodEnd : now;
      start = base;
      end = addDays(base, periodDays);
    }

    await subscription.update(
      {
        planId: plan.id,
        status: SubscriptionStatus.ACTIVE,
        currentPeriodStart: start,
        currentPeriodEnd: end,
        graceEndsAt: null,
        lastReminderKey: null,
        ...(kind === "renewal" ? {} : { cancelledAt: null }),
      },
      { transaction: t }
    );

    if (kind === "renewal") {
      if (meta.scheduledChangeId) {
        await ScheduledPlanChange.update(
          { status: ScheduledChangeStatus.APPLIED, appliedAt: now },
          { where: { id: meta.scheduledChangeId, status: ScheduledChangeStatus.PENDING }, transaction: t }
        );
      }
    } else {
      // A downgrade scheduled before this payment no longer makes sense
      await ScheduledPlanChange.update(
        { status: ScheduledChangeStatus.CANCELLED },
        { where: { subscriptionId: subscription.id, status: ScheduledChangeStatus.PENDING }, transaction: t }
      );
    }
    return end;
  }

  /**
   * The ONE place a confirmed payment changes a subscription. Called by the confirm endpoint, the webhook, the
   * Direct Debit callback and the sweeper; they can run at the same moment and the result is the same: the payment row
   * is locked, success is final, and the amount is checked against what we stored.
   * If the subscription has moved on since the payment was started (already renewed, plan changed, already ended), the
   * money is not lost and not applied twice: it is credited to the merchant's wallet instead.
   */
  static async settle(reference: string, options: { source: string; merchantId?: string; paidKobo?: number }): Promise<SettleResult> {
    const sequelize = Wallet.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");
    const now = new Date();

    const result = await sequelize.transaction(async (t) => {
      const where: any = { providerReference: reference, paymentProvider: PAGA_PROVIDER, type: TransactionType.SUBSCRIPTION_PAYMENT };
      if (options.merchantId) where.merchantId = options.merchantId;
      const payment = await Transaction.findOne({ where, lock: true, transaction: t });
      if (!payment) throw new HttpException(404, "Payment not found. Please ensure the payment reference is correct.");

      const amount = Number(payment.amount);
      if (options.paidKobo !== undefined && Number(options.paidKobo) !== amount) {
        throw new HttpException(400, "Payment amount does not match the subscription payment request.");
      }

      const meta = (payment.metadata || {}) as Record<string, any>;
      const kind = (meta.kind || "subscribe") as BillingKind;
      const subscription = await Subscription.findOne({ where: { merchantId: payment.merchantId }, lock: true, transaction: t });
      const planNow = subscription ? await Plan.findByPk(subscription.planId, { transaction: t }) : null;

      if (payment.status === TransactionStatus.SUCCESS) {
        return {
          outcome: "already_settled" as const,
          kind,
          amountKobo: amount,
          planName: planNow?.displayName || "",
          periodEnd: subscription?.currentPeriodEnd || null,
          walletBalanceKobo: null as number | null,
          merchantId: payment.merchantId,
          wallet: null as Wallet | null,
        };
      }

      const wasLate = payment.status === TransactionStatus.FAILED;
      const baseMeta = { ...meta, settlementSource: options.source, settledAt: now.toISOString(), ...(wasLate ? { lateSuccess: true } : {}) };

      if (subscription && this.isEligible(subscription, kind, meta)) {
        const periodEnd = await this.applyPlan(subscription, kind, meta, now, t);
        await payment.update({ status: TransactionStatus.SUCCESS, metadata: { ...baseMeta, appliedAs: "plan_change" } }, { transaction: t });
        const plan = await Plan.findByPk(meta.planId, { transaction: t });
        return {
          outcome: "applied" as const,
          kind,
          amountKobo: amount,
          planName: plan?.displayName || "",
          periodEnd,
          walletBalanceKobo: null as number | null,
          merchantId: payment.merchantId,
          wallet: null as Wallet | null,
        };
      }

      // Not applicable any more: keep the merchant's money in their wallet
      const wallet = await Wallet.findOne({ where: { merchantId: payment.merchantId }, lock: true, transaction: t });
      if (!wallet) throw new HttpException(500, "Wallet not found. Please contact support.");
      await wallet.increment("balance", { by: amount, transaction: t });
      await Transaction.create(
        {
          merchantId: payment.merchantId,
          walletId: wallet.id,
          type: TransactionType.WALLET_FUNDING,
          amount,
          status: TransactionStatus.SUCCESS,
          paymentMethod: payment.paymentMethod,
          paymentProvider: PAGA_PROVIDER,
          providerReference: `LATE-${reference}`,
          description: "Subscription payment credited to your wallet (the plan had already changed)",
          metadata: { creditedFrom: reference, reason: "subscription_changed_before_payment" },
        } as any,
        { transaction: t }
      );
      await payment.update({ status: TransactionStatus.SUCCESS, metadata: { ...baseMeta, appliedAs: "wallet_credit" } }, { transaction: t });
      await wallet.reload({ transaction: t });
      console.warn(`[Subscription] ${reference}: subscription changed before payment; credited ${amount} kobo to the wallet`);
      return {
        outcome: "wallet_credit" as const,
        kind,
        amountKobo: amount,
        planName: planNow?.displayName || "",
        periodEnd: subscription?.currentPeriodEnd || null,
        walletBalanceKobo: wallet.balance,
        merchantId: payment.merchantId,
        wallet,
      };
    });

    // Alerts go out after the database transaction has committed, and only once
    if (result.outcome === "applied") {
      notifySubscription(result.kind === "renewal" ? "renewed" : "upgraded", {
        merchantId: result.merchantId,
        planName: result.planName,
        amountKobo: result.amountKobo,
        periodEnd: result.periodEnd,
        reference,
      });
    } else if (result.outcome === "wallet_credit" && result.wallet) {
      WalletService.queueWalletFundingNotification(`LATE-${reference}`, { amount: result.amountKobo, wasAlreadySettled: false, wallet: result.wallet });
    }

    return {
      outcome: result.outcome,
      kind: result.kind,
      amountKobo: result.amountKobo,
      planName: result.planName,
      periodEnd: result.periodEnd,
      walletBalanceKobo: result.walletBalanceKobo,
    };
  }

  /**
   * A renewal attempt that definitely failed (the bank refused the charge). The payment row is closed, the subscription
   * becomes past_due and gets its grace period. It is safe to call repeatedly.
   */
  static async markAttemptFailed(reference: string, reason: string): Promise<{ merchantId: string; planName: string; amountKobo: number; graceEndsAt: Date | null } | null> {
    const sequelize = Wallet.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");

    const outcome = await sequelize.transaction(async (t) => {
      const payment = await Transaction.findOne({
        where: { providerReference: reference, paymentProvider: PAGA_PROVIDER, type: TransactionType.SUBSCRIPTION_PAYMENT },
        lock: true,
        transaction: t,
      });
      if (!payment || payment.status !== TransactionStatus.PENDING) return null;
      await payment.update(
        { status: TransactionStatus.FAILED, metadata: { ...(payment.metadata || {}), failureReason: reason, failedAt: new Date().toISOString() } },
        { transaction: t }
      );

      const meta = (payment.metadata || {}) as Record<string, any>;
      const subscription = await Subscription.findOne({ where: { merchantId: payment.merchantId }, lock: true, transaction: t });
      if (!subscription || !subscription.currentPeriodEnd || !sameInstant(subscription.currentPeriodEnd, meta.periodEnd)) {
        return { merchantId: payment.merchantId, planName: "", amountKobo: Number(payment.amount), graceEndsAt: null as Date | null };
      }
      const graceEndsAt = subscription.graceEndsAt || addDays(subscription.currentPeriodEnd, applicationConfig.subscriptions.graceDays);
      await subscription.update({ status: SubscriptionStatus.PAST_DUE, graceEndsAt }, { transaction: t });
      const plan = await Plan.findByPk(subscription.planId, { transaction: t });
      return { merchantId: payment.merchantId, planName: plan?.displayName || "", amountKobo: Number(payment.amount), graceEndsAt };
    });
    return outcome;
  }

  // ───────────── Confirming ─────────────

  /** Ask Paga about a Direct Debit charge: paid, still waiting, or refused. A paid amount that differs is never applied. */
  static async checkCharge(payment: Transaction): Promise<{ state: "paid"; paidKobo: number } | { state: "waiting" } | { state: "failed"; reason: string }> {
    const reference = payment.providerReference as string;
    let status;
    try {
      status = await getPagaCollectClient().chargeStatus(reference);
    } catch (error) {
      throw toUnavailable(error);
    }
    if (status.state === "success") {
      const expected = Number(payment.amount);
      if (status.amountKobo !== null && status.amountKobo !== expected) {
        await WalletFundingPaga.recordUnmatched(reference, status.amountKobo, "amount_mismatch", { expectedKobo: expected, paidKobo: status.amountKobo, source: "charge_status" });
        throw new HttpException(409, "The amount collected does not match this subscription payment. Our team has been notified.");
      }
      return { state: "paid", paidKobo: expected };
    }
    if (status.state === "failed") return { state: "failed", reason: "The bank refused the charge" };
    return { state: "waiting" };
  }

  /** What the return page calls. "Not paid yet" is a normal answer (202), never a failure. */
  static async confirm(merchantId: string, reference: string) {
    const payment = await Transaction.findOne({
      where: { merchantId, providerReference: reference, paymentProvider: PAGA_PROVIDER, type: TransactionType.SUBSCRIPTION_PAYMENT },
    });
    if (!payment) throw new HttpException(404, "Payment not found. Please ensure the payment reference is correct.");

    let settled: SettleResult;
    if (payment.status === TransactionStatus.SUCCESS) {
      settled = await this.settle(reference, { source: "confirm_payment", merchantId });
    } else {
      const isCharge = (payment.metadata || {}).channel === CHANNEL_DIRECT_DEBIT;
      const outcome = isCharge ? await this.checkCharge(payment) : await WalletFundingPaga.check(payment);
      if (outcome.state === "waiting") {
        return { pending: true as const, message: "We haven't received confirmation of this payment yet. If you have paid, your plan will update automatically within a few minutes.", subscription: await this.summary(merchantId) };
      }
      if (outcome.state === "failed") {
        await this.markAttemptFailed(reference, outcome.reason);
        throw new HttpException(400, "The payment was not successful.");
      }
      settled = await this.settle(reference, { source: "confirm_payment", merchantId, paidKobo: outcome.paidKobo });
    }

    return {
      pending: false as const,
      message:
        settled.outcome === "wallet_credit"
          ? `Your payment of ₦${(settled.amountKobo / 100).toLocaleString()} arrived after your plan had already changed, so it was added to your wallet.`
          : settled.outcome === "already_settled"
            ? "This payment has already been confirmed."
            : `Payment confirmed. You're on the ${settled.planName} plan until ${settled.periodEnd ? new Date(settled.periodEnd).toISOString().split("T")[0] : ""}.`,
      outcome: settled.outcome,
      subscription: await this.summary(merchantId),
    };
  }

  static async summary(merchantId: string) {
    const subscription = await Subscription.findOne({ where: { merchantId } });
    if (!subscription) return null;
    const plan = await Plan.findByPk(subscription.planId);
    return {
      plan: plan ? { id: plan.id, name: plan.name, displayName: plan.displayName, price: plan.price, priceInNaira: plan.price / 100 } : null,
      status: subscription.status,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      graceEndsAt: subscription.graceEndsAt,
      autoRenew: subscription.autoRenew,
    };
  }
}
