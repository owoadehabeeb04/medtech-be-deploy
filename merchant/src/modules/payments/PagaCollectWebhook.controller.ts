import { Request, Response, NextFunction } from "express";
import { Op } from "sequelize";
import { verifyChargeCallback, verifyMandateCallback } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { TransactionType } from "../../constants/enums";
import { Transaction } from "../transactions/Transaction.model";
import { PagaCollectEvents } from "./PagaCollectEvents";
import { PaymentEventService } from "./PaymentEvent.service";
import { PAGA_PROVIDER } from "../wallet/WalletFundingPaga.service";

const reply = (res: Response, next: NextFunction, status: number, message: string) => {
  res.status(status);
  res.response = { message, statusCode: status };
  return next();
};

/**
 * Paga Collect (Direct Debit) -> callBackUrl: mandate changes ("Tokenization") and finished charges ("Charge_Complete").
 * Same order of work as every payment callback: store first, check the hash, then act. A charge result is never trusted
 * from the callback alone: we ask Paga for the charge status before moving any money or giving a plan.
 */
export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;
    const eventName = typeof body.event === "string" ? body.event : "";
    const reference = typeof body.referenceNumber === "string" ? body.referenceNumber : null;
    const hashKey = applicationConfig.paga.hashKey;

    const isMandate = eventName === "Tokenization";
    const isCharge = eventName === "Charge_Complete";
    const verdict = isMandate ? verifyMandateCallback(body, hashKey) : isCharge ? verifyChargeCallback(body, hashKey) : { valid: false, reason: "unknown event" };

    const { event, duplicate } = await PaymentEventService.record({
      provider: PAGA_PROVIDER,
      eventType: `collect:${eventName || "unknown"}`,
      dedupeKey: `${eventName}:${body.notificationId}`,
      reference,
      payload: { ...body, hash: undefined },
      signatureValid: verdict.valid,
    });

    if (!verdict.valid) {
      if (!isMandate && !isCharge) return reply(res, next, 200, "Ignored");
      return reply(res, next, 401, "Invalid signature");
    }
    if (duplicate && !PaymentEventService.shouldProcess(event)) return reply(res, next, 200, "Already received");

    try {
      if (isMandate) {
        const outcome = await PagaCollectEvents.handleMandate(body);
        if (outcome === "ignored") await PaymentEventService.markIgnored(event.id, "no matching mandate");
        else await PaymentEventService.markProcessed(event.id);
      } else {
        // The other service shares this Paga account; renewal charges are ours (MER-)
        if (!reference || !reference.startsWith("MER-")) {
          await PaymentEventService.markIgnored(event.id, "reference does not belong to the merchant service");
          return reply(res, next, 200, "Ignored");
        }
        const payment = await Transaction.findOne({
          where: { providerReference: reference, paymentProvider: PAGA_PROVIDER, type: { [Op.eq]: TransactionType.SUBSCRIPTION_PAYMENT } } as any,
        });
        if (!payment) {
          await PaymentEventService.markIgnored(event.id, "no matching charge");
          return reply(res, next, 200, "Received");
        }
        await PagaCollectEvents.handleCharge(payment, body);
        await PaymentEventService.markProcessed(event.id);
      }
    } catch (error) {
      await PaymentEventService.markFailed(event.id, error);
      throw error;
    }

    return reply(res, next, 200, "Webhook received");
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/payments/paga/collect-webhook:
 *   post:
 *     summary: "Paga Direct Debit webhook"
 *     description: "Called by Paga (not by apps) for automatic subscription renewal: when the merchant's bank verifies or approves a Direct Debit mandate (event Tokenization), and when a charge finishes (event Charge_Complete). Public: authenticated by the hash in the body, not a login. Mandate hash = SHA-512 of statusCode + timeStamp + accountNumber + bankName + referenceNumber + mandateStatus + hash key; charge hash = SHA-512 of statusCode + referenceNumber + accountReference + amount (two decimals) + hash key. The event is stored first; a charge result is confirmed with Paga's charge-status call before the plan is renewed. Replies 200 once stored or deliberately ignored (including references of the other service); 401 for a bad hash; 5xx only on our own failure so Paga retries. This URL is given to Paga as callBackUrl when a mandate is created; the server IP must be whitelisted for the Collect channel."
 *     operationId: "merchant_post_api_v1_merchant_payments_paga_collect_webhook"
 *     tags: ["Payments"]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               event: { type: string, enum: ["Tokenization", "Charge_Complete"] }
 *               notificationId: { type: string }
 *               statusCode: { type: string, example: "0" }
 *               referenceNumber: { type: string, example: "MER-REN-1a2b3c4d-20261201-1" }
 *               accountReference: { type: string, example: "MER-ACC-3f9a1c0b7d2e4a65b8c1" }
 *               mandateStatus: { type: string, example: "APPROVED" }
 *               amount: { type: string, example: "5000.00" }
 *               hash: { type: string }
 *     responses:
 *       200:
 *         description: "Stored and handled, or deliberately ignored"
 *       401:
 *         description: "Invalid signature"
 */
