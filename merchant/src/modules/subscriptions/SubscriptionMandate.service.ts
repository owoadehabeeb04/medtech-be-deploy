import { Op } from "sequelize";
import { v4 as uuidv4 } from "uuid";
import { HttpException, PagaError } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { Merchant } from "../merchant/Merchant.model";
import { StoreDetails } from "../store_details/StoreDetails.model";
import { normalizePhone } from "../merchant/phone.util";
import { Plan } from "./Plan.model";
import { Subscription } from "./Subscription.model";
import { LIVE_MANDATE_STATUSES, MandateStatus, SubscriptionMandate } from "./SubscriptionMandate.model";
import { addDays } from "./SubscriptionPricing";
import { notifySubscription } from "./SubscriptionNotify";
import { getPagaCollectClient, PagaNotConfiguredError } from "../../service/Payments/PagaClients";
import { toUnavailable } from "../wallet/WalletFundingPaga.service";

export const COLLECT_WEBHOOK_PATH = "/api/v1/merchant/payments/paga/collect-webhook";
const MAX_DISABLE_ATTEMPTS = 5;
const REFRESH_MIN_AGE_MS = 60 * 1000;

const ref = (prefix: string) => `${prefix}${uuidv4().replace(/-/g, "").substring(0, 20)}`;

let bankCache: { at: number; banks: Array<{ id: string; name: string }> } | null = null;

/** Paga's mandate state words -> ours. Anything unknown is ignored (never guessed). */
const STATE_MAP: Record<string, MandateStatus> = {
  PENDING: MandateStatus.PENDING,
  VERIFIED: MandateStatus.VERIFIED,
  APPROVED: MandateStatus.APPROVED,
  REJECTED: MandateStatus.REJECTED,
};
// Forward-only: a late or repeated callback can never move a mandate backwards
const RANK: Record<string, number> = {
  [MandateStatus.PENDING]: 0,
  [MandateStatus.VERIFIED]: 1,
  [MandateStatus.APPROVED]: 2,
};

export const describeMandate = (mandate: SubscriptionMandate | null) => {
  if (!mandate) return null;
  const waiting = mandate.status === MandateStatus.PENDING || mandate.status === MandateStatus.VERIFIED;
  return {
    id: mandate.id,
    status: mandate.status,
    bankName: mandate.bankName,
    accountLast4: mandate.accountLast4,
    ceiling: mandate.ceilingKobo,
    ceilingInNaira: mandate.ceilingKobo / 100,
    expiresAt: mandate.expiresAt,
    // What the customer does next (only while the bank has not approved yet)
    activation: waiting
      ? {
          amount: mandate.activationAmountKobo,
          amountInNaira: mandate.activationAmountKobo !== null ? mandate.activationAmountKobo / 100 : null,
          accountNumber: mandate.activationAccountNumber,
          bankName: mandate.activationBankName,
          instructions:
            "From the bank account you entered, send the amount shown to the account shown, using your mobile banking app, internet banking or at a branch (USSD, ATM and POS transfers do not count). Your bank then approves automatic renewal, which can take from a few hours up to 7 days. Until then, renew by paying in the app.",
        }
      : null,
    createdAt: mandate.createdAt,
  };
};

export class SubscriptionMandateService {
  /** Highest charge a mandate may take: Paga cannot raise it later, so it covers the most expensive plan. */
  static async ceilingKobo(): Promise<number> {
    const max = (await Plan.max("price", { where: { isActive: true } })) as number | null;
    return Number(max) || 0;
  }

  static async listBanks(): Promise<Array<{ id: string; name: string }>> {
    if (bankCache && Date.now() - bankCache.at < applicationConfig.paga.bankListCacheMs) return bankCache.banks;
    try {
      const result = await getPagaCollectClient().banks("BNK-" + uuidv4().replace(/-/g, "").substring(0, 20));
      const banks = result.banks.filter((b: { uuid: string; name: string }) => b.uuid && b.name).map((b: { uuid: string; name: string }) => ({ id: b.uuid, name: b.name }));
      if (banks.length === 0) throw new HttpException(503, "The bank list is unavailable right now. Please try again shortly.");
      bankCache = { at: Date.now(), banks };
      return banks;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw toUnavailable(error);
    }
  }

  static async liveMandate(subscriptionId: string): Promise<SubscriptionMandate | null> {
    return SubscriptionMandate.findOne({ where: { subscriptionId, status: { [Op.in]: LIVE_MANDATE_STATUSES } }, order: [["createdAt", "DESC"]] });
  }

  /** The mandate the renewal job may charge: approved, not being disabled, not expired, and big enough for the price. */
  static usable(mandate: SubscriptionMandate | null, priceKobo: number, now: Date = new Date()): boolean {
    if (!mandate || mandate.status !== MandateStatus.APPROVED || mandate.disableRequestedAt) return false;
    if (mandate.expiresAt && mandate.expiresAt.getTime() <= now.getTime()) return false;
    return mandate.ceilingKobo >= priceKobo;
  }

  /**
   * Start automatic renewal. Safe to repeat: if a mandate is already being set up or active, that one is returned.
   * The full account number goes to Paga once and is never stored (only the last four digits).
   */
  static async setup(merchantId: string, input: { bankId: string; accountNumber: string; address?: string }) {
    const sequelize = SubscriptionMandate.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");

    const merchant = await Merchant.findByPk(merchantId);
    if (!merchant) throw new HttpException(404, "Merchant account not found.");
    const store = await StoreDetails.findOne({ where: { merchantId } });
    const address = (input.address || [store?.businessAddress, store?.city, store?.state].filter(Boolean).join(", ")).trim();
    if (!address) throw new HttpException(400, "Your bank needs the address registered on this account. Please enter it.");

    const banks = await this.listBanks();
    const bank = banks.find((b) => b.id === input.bankId);
    if (!bank) throw new HttpException(400, "Please choose a bank from the list.");

    const ceiling = await this.ceilingKobo();
    const phone = normalizePhone(merchant.phoneCountryCode, merchant.phoneNumber);

    // Create our record first (one live mandate per subscription, enforced by a unique index as a second guard)
    const created = await sequelize.transaction(async (t) => {
      const subscription = await Subscription.findOne({ where: { merchantId }, lock: true, transaction: t });
      if (!subscription) throw new HttpException(404, "No subscription found.");
      const plan = await Plan.findByPk(subscription.planId, { transaction: t });
      if (!plan || plan.price <= 0) throw new HttpException(400, "Automatic renewal is only needed on a paid plan.");

      const existing = await SubscriptionMandate.findOne({
        where: { subscriptionId: subscription.id, status: { [Op.in]: LIVE_MANDATE_STATUSES } },
        transaction: t,
      });
      if (existing) return { mandate: existing, isNew: false };

      const mandate = await SubscriptionMandate.create(
        {
          merchantId,
          subscriptionId: subscription.id,
          referenceNumber: ref("MER-MND-"),
          accountReference: ref("MER-ACC-"),
          status: MandateStatus.PENDING,
          bankId: bank.id,
          bankName: bank.name,
          accountLast4: input.accountNumber.slice(-4),
          ceilingKobo: ceiling,
          expiresAt: addDays(new Date(), 365 * applicationConfig.subscriptions.mandateYears - 1),
          metadata: {},
        } as any,
        { transaction: t }
      );
      return { mandate, isNew: true };
    });

    if (!created.isNew) return describeMandate(created.mandate);

    const mandate = created.mandate;
    try {
      const response = await getPagaCollectClient().createDirectDebitMandate({
        referenceNumber: mandate.referenceNumber,
        accountReference: mandate.accountReference,
        amountKobo: mandate.ceilingKobo,
        payer: {
          name: `${merchant.firstName} ${merchant.lastName}`.trim(),
          phoneNumber: "0" + phone.national,
          email: merchant.email,
          address,
          bankId: bank.id,
          bankAccountNumber: input.accountNumber,
        },
        payeeName: "QuickMedic",
        callBackUrl: applicationConfig.payments.publicBaseUrl + COLLECT_WEBHOOK_PATH,
        expiryDateTimeUTC: (mandate.expiresAt as Date).toISOString(),
      });

      if (response.statusCode !== "0") {
        await mandate.update({ status: MandateStatus.REJECTED, metadata: { reason: response.statusMessage, code: response.statusCode } });
        throw new HttpException(400, response.statusMessage || "Your bank details could not be accepted. Please check them and try again.");
      }
      await mandate.update({
        activationAmountKobo: response.activation.amountKobo || null,
        activationAccountNumber: response.activation.accountNumber,
        activationBankName: response.activation.bankName,
        lastCheckedAt: new Date(),
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // We cannot tell whether Paga created it. It can never be charged without our row being approved, so close ours and let the merchant retry.
      await mandate.update({ status: MandateStatus.REJECTED, metadata: { reason: "create_unconfirmed", detail: (error as Error).message } });
      if (error instanceof PagaError && error.kind === "api") {
        throw new HttpException(400, error.message);
      }
      throw toUnavailable(error);
    }
    return describeMandate(mandate);
  }

  /** The merchant's mandate (live one first, else the latest). Waiting ones are re-checked with Paga at most once a minute. */
  static async current(merchantId: string) {
    const subscription = await Subscription.findOne({ where: { merchantId } });
    if (!subscription) throw new HttpException(404, "No subscription found.");
    let mandate = await this.liveMandate(subscription.id);
    if (mandate && (mandate.status === MandateStatus.PENDING || mandate.status === MandateStatus.VERIFIED)) {
      const age = mandate.lastCheckedAt ? Date.now() - mandate.lastCheckedAt.getTime() : Infinity;
      if (age > REFRESH_MIN_AGE_MS) {
        try {
          await this.refresh(mandate);
        } catch (error) {
          // Showing the last known state is better than an error
          console.error("[Mandate] refresh failed:", (error as Error).message);
        }
        mandate = (await SubscriptionMandate.findByPk(mandate.id)) || mandate;
      }
    }
    if (!mandate) mandate = await SubscriptionMandate.findOne({ where: { subscriptionId: subscription.id }, order: [["createdAt", "DESC"]] });
    return describeMandate(mandate);
  }

  /** Ask Paga where a waiting mandate stands (backup for a missed callback). */
  static async refresh(mandate: SubscriptionMandate): Promise<void> {
    const status = await getPagaCollectClient().mandateStatus(mandate.referenceNumber);
    await mandate.update({ lastCheckedAt: new Date() });
    if (status.mandateState) await this.applyState(mandate.referenceNumber, status.mandateState, "status");
  }

  /** Apply a mandate state that came from a signed callback or from Paga's status call. Forward-only and repeat-safe. */
  static async applyState(referenceNumber: string, pagaState: string, source: string): Promise<SubscriptionMandate | null> {
    const next = STATE_MAP[String(pagaState || "").toUpperCase()];
    if (!next) return null;
    const sequelize = SubscriptionMandate.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");

    const outcome = await sequelize.transaction(async (t) => {
      const mandate = await SubscriptionMandate.findOne({ where: { referenceNumber }, lock: true, transaction: t });
      if (!mandate) return null;
      if (!LIVE_MANDATE_STATUSES.includes(mandate.status as MandateStatus)) return { mandate, changed: false };
      if (next === MandateStatus.REJECTED) {
        await mandate.update({ status: MandateStatus.REJECTED, metadata: { ...(mandate.metadata || {}), source } }, { transaction: t });
        return { mandate, changed: true };
      }
      if ((RANK[next] ?? -1) <= (RANK[mandate.status] ?? -1)) return { mandate, changed: false };
      await mandate.update({ status: next, metadata: { ...(mandate.metadata || {}), [`${next}At`]: new Date().toISOString(), source } }, { transaction: t });
      return { mandate, changed: true };
    });

    if (outcome && outcome.changed) {
      const sub = await Subscription.findByPk(outcome.mandate.subscriptionId);
      const plan = sub ? await Plan.findByPk(sub.planId) : null;
      if (outcome.mandate.status === MandateStatus.APPROVED) {
        notifySubscription("mandate_approved", { merchantId: outcome.mandate.merchantId, planName: plan?.displayName || "" });
      } else if (outcome.mandate.status === MandateStatus.REJECTED) {
        notifySubscription("mandate_rejected", { merchantId: outcome.mandate.merchantId, planName: plan?.displayName || "" });
      }
    }
    return outcome ? outcome.mandate : null;
  }

  /**
   * Stop automatic renewal. Our row is closed FIRST (so nothing can charge it from this moment), then Paga is told.
   * If Paga cannot be reached the job keeps trying.
   */
  static async disableForSubscription(subscriptionId: string): Promise<number> {
    const live = await SubscriptionMandate.findAll({ where: { subscriptionId, status: { [Op.in]: LIVE_MANDATE_STATUSES } } });
    for (const mandate of live) {
      await mandate.update({
        status: MandateStatus.DISABLED,
        disableRequestedAt: new Date(),
        metadata: { ...(mandate.metadata || {}), previousStatus: mandate.status },
      });
      await this.finishDisable(mandate).catch((error) => console.error("[Mandate] disable will be retried:", (error as Error).message));
    }
    return live.length;
  }

  /** Tell Paga to disable a mandate we have already closed. Safe to repeat. */
  static async finishDisable(mandate: SubscriptionMandate): Promise<void> {
    if (mandate.disabledAt) return;
    const meta = (mandate.metadata || {}) as Record<string, any>;
    const attempts = Number(meta.disableAttempts || 0) + 1;
    try {
      const response = await getPagaCollectClient().disableMandate({ referenceNumber: ref("MER-DIS-"), accountReference: mandate.accountReference });
      if (response.statusCode === "0") {
        await mandate.update({ disabledAt: new Date(), metadata: { ...meta, disableAttempts: attempts } });
        return;
      }
      throw new Error(`Paga answered ${response.statusCode}: ${response.statusMessage}`);
    } catch (error) {
      const givingUp = attempts >= MAX_DISABLE_ATTEMPTS;
      await mandate.update({
        // After several tries (e.g. a mandate that was never approved) stop; our row is closed so it can never be charged by us
        ...(givingUp ? { disabledAt: new Date() } : {}),
        metadata: { ...meta, disableAttempts: attempts, disableError: (error as Error).message, ...(givingUp ? { disableGaveUp: true } : {}) },
      });
      if (error instanceof PagaNotConfiguredError) throw error;
      throw error;
    }
  }
}
