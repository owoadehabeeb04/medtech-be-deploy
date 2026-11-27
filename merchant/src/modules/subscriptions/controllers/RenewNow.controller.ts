import { Request, Response, NextFunction } from "express";
import { validateSchema } from "@medtech/utils";
import { SubscriptionBilling } from "../SubscriptionBilling.service";
import { IdempotencyService } from "../../payments/Idempotency.service";
import { renewSchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;
    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(renewSchema, req.body);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }
    const run = (): Promise<any> =>
      value.paymentMethod === "wallet"
        ? SubscriptionBilling.renewFromWallet(String(user.id))
        : SubscriptionBilling.startRenewalCheckout(String(user.id), value.paymentMethod, value.returnUrl);
    const idempotencyKey = req.get("Idempotency-Key");
    const result = idempotencyKey
      ? (await IdempotencyService.run(`merchant:${user.id}:subscription-renew`, idempotencyKey, req.body, run)).value
      : await run();

    res.status(200);
    res.response = { message: "Renewal payment started", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/renew:
 *   post:
 *     summary: "Pay the renewal now (pay link)"
 *     description: "Pays the renewal that is due (from the wallet immediately, or by a card or bank-transfer Paga Checkout link): the merchant pays this themselves when automatic renewal is not set up, was not approved yet, or a charge failed. Open from 3 days before the plan ends until the end of the 5-day grace period. The plan renewed is the one a scheduled downgrade points to, if any; the new period starts when the old one ends (or now, if it already ended), so no days are lost. Redirect the merchant to authorizationUrl; Paga returns them to the /callback page with charge_reference, which the page sends to POST /subscriptions/confirm-payment."
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_renew"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: false
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [paymentMethod]
 *             properties:
 *               paymentMethod: { type: string, enum: [wallet, card, bank_transfer], description: "wallet renews immediately from the wallet balance; card and bank_transfer return a Paga Checkout link." }
 *               returnUrl: { type: string, format: uri }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       400:
 *         description: "Free plan, renewal not open yet, plan already ended, or a scheduled move to Free"
 *       401:
 *         description: "Authentication required"
 *       503:
 *         description: "Payments are temporarily unavailable. Safe to retry."
 */
