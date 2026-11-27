import { Request, Response, NextFunction } from "express";
import { SubscriptionService } from "../Subscription.service";
import { validateSchema } from "@medtech/utils";
import { IdempotencyService } from "../../payments/Idempotency.service";
import { upgradePlanSchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;

    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(upgradePlanSchema, req.body);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }

    const run = () => SubscriptionService.upgradePlan(
      String(user.id),
      value.planId,
      value.paymentMethod,
      value.returnUrl
    );

    // With an Idempotency-Key header, a retry (double tap, network drop) returns the first result instead of paying twice
    const idempotencyKey = req.get("Idempotency-Key");
    const result = idempotencyKey
      ? (await IdempotencyService.run(`merchant:${user.id}:subscription-upgradePlan`, idempotencyKey, req.body, run)).value
      : await run();

    res.status(200);
    res.response = {
      message: "Plan upgrade initiated successfully",
      statusCode: 200,
      data: result,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/upgrade:
 *   post:
 *     summary: "Upgrade plan"
 *     description: "Move to a higher plan in the middle of a paid period. The merchant pays only the price difference for the days left (example: Bronze 5,000 to Gold 15,000 with 10 of 30 days left = 3,333.33) and the renewal date does not change; at renewal the full new price applies. Use GET /subscriptions/quote to show the amount first. From the Free plan this is the same as subscribe. Refused with 409 while a renewal charge is being processed by the bank, and with 400 once the period has ended (renew first). paymentMethod wallet pays immediately; card or bank_transfer returns a Paga Checkout link, confirmed through POST /subscriptions/confirm-payment exactly as for subscribe. The amount is always set by the server. If the subscription changes before a payment arrives (for example it was renewed meanwhile), the money is added to the merchant wallet instead of being applied twice."
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_upgrade"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: false
 *         schema: { type: string }
 *         description: "Any unique value (e.g. a UUID). Repeating the request with the same key and body returns the first result instead of charging twice; the same key with a different body returns 409."
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: "#/components/schemas/UpgradePlanRequest"
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/UpgradePlanResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Authentication required"
 *       409:
 *         description: "Idempotency-Key reused with a different request, another request with this key still running, or a renewal charge is being processed by the bank"
 *       503:
 *         description: "Payments are temporarily unavailable (Paga not reachable or not configured). Safe to retry."
 */
