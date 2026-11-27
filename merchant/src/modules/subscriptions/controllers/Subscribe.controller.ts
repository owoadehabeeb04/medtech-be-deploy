import { Request, Response, NextFunction } from "express";
import { SubscriptionService } from "../Subscription.service";
import { validateSchema } from "@medtech/utils";
import { IdempotencyService } from "../../payments/Idempotency.service";
import { subscribeSchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;

    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(subscribeSchema, req.body);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }

    const run = () => SubscriptionService.subscribe(
      String(user.id),
      value.planId,
      value.paymentMethod,
      value.returnUrl
    );

    // With an Idempotency-Key header, a retry (double tap, network drop) returns the first result instead of paying twice
    const idempotencyKey = req.get("Idempotency-Key");
    const result = idempotencyKey
      ? (await IdempotencyService.run(`merchant:${user.id}:subscription-subscribe`, idempotencyKey, req.body, run)).value
      : await run();

    res.status(200);
    res.response = {
      message: "Subscription initiated successfully",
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
 * /api/v1/merchant/subscriptions/subscribe:
 *   post:
 *     summary: "Subscribe"
 *     description: "Move from the Free plan to a paid plan. paymentMethod wallet: paid immediately from the wallet in one locked step. card or bank_transfer: returns a Paga Checkout link (authorizationUrl); redirect the merchant to it. Paga then sends them to the merchant app /callback page (or the returnUrl given, if its origin is allowed) with charge_reference, status_message and status_code; that page must send charge_reference to POST /subscriptions/confirm-payment and never trust the redirect values. The plan also activates automatically when Paga confirms, so closing the page loses nothing. The amount is always set by the server. Send an Idempotency-Key header to make retries safe."
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_subscribe"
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
 *             $ref: "#/components/schemas/SubscribeRequest"
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/SubscribeResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Authentication required"
 *       409:
 *         description: "Idempotency-Key reused with a different request, another request with this key still running, or a renewal charge is being processed by the bank"
 *       503:
 *         description: "Payments are temporarily unavailable (Paga not reachable or not configured). Safe to retry."
 */
