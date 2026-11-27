import { SubscriptionMandate } from "../subscriptions/SubscriptionMandate.model";
import { SubscriptionMandateService } from "../subscriptions/SubscriptionMandate.service";
import { SubscriptionBilling } from "../subscriptions/SubscriptionBilling.service";
import { Transaction } from "../transactions/Transaction.model";
import { TransactionStatus } from "../../constants/enums";
import { notifySubscription } from "../subscriptions/SubscriptionNotify";

/** What a verified Direct Debit callback does. Kept apart from the HTTP controller so the job and tests can reuse it. */
export class PagaCollectEvents {
  static async handleMandate(body: Record<string, any>): Promise<"applied" | "ignored"> {
    const mandate = await SubscriptionMandate.findOne({
      where: body.accountReference ? { accountReference: String(body.accountReference) } : { referenceNumber: String(body.referenceNumber) },
    });
    const byReference = mandate || (await SubscriptionMandate.findOne({ where: { referenceNumber: String(body.referenceNumber) } }));
    if (!byReference) return "ignored";
    await SubscriptionMandateService.applyState(byReference.referenceNumber, String(body.mandateStatus || ""), "callback");
    return "applied";
  }

  /**
   * A charge finished. Success is confirmed with Paga before anything changes; a refusal is confirmed too. "In process"
   * results (status 1) are left to the renewal job.
   */
  static async handleCharge(payment: Transaction, body: Record<string, any>): Promise<void> {
    if (payment.status === TransactionStatus.SUCCESS) return;
    if (String(body.statusCode) === "1") return;

    const outcome = await SubscriptionBilling.checkCharge(payment);
    const reference = payment.providerReference as string;
    if (outcome.state === "paid") {
      await SubscriptionBilling.settle(reference, { source: "collect_webhook", paidKobo: outcome.paidKobo });
    } else if (outcome.state === "failed") {
      const failed = await SubscriptionBilling.markAttemptFailed(reference, outcome.reason);
      if (failed) {
        notifySubscription("payment_failed", {
          merchantId: failed.merchantId,
          planName: failed.planName,
          amountKobo: failed.amountKobo,
          graceEndsAt: failed.graceEndsAt,
          reason: "your bank could not complete the charge",
          reference,
        });
      }
    }
    // "waiting": the callback arrived before Paga's own status caught up; the job asks again
  }
}



