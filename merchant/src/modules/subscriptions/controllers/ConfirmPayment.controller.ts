import { Request, Response, NextFunction } from "express";
import { SubscriptionService } from "../Subscription.service";
import { validateSchema } from "@medtech/utils";
import { confirmPaymentSchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;

    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(confirmPaymentSchema, req.body);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }

    const result = await SubscriptionService.confirmPayment(
      String(user.id),
      value.reference
    );

    // 202: not paid (yet), still possible. 200: confirmed.
    const pending = Boolean((result as any).pending);
    res.status(pending ? 202 : 200);
    res.response = {
      message: result.message,
      statusCode: pending ? 202 : 200,
      data: pending ? { status: "pending", subscription: result.subscription } : result.subscription,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/confirm-payment:
 *   post:
 *     summary: "Confirm payment"
 *     description: "What the /callback page calls after the merchant returns from paying. For Paga payments (references starting MER-SUB- for a card or bank-transfer payment, MER-REN- for an automatic renewal) the backend asks Paga itself and answers: 200 confirmed (the plan is active, or the money was added to the wallet if the subscription had already changed), 202 not confirmed yet (nothing is lost; the plan updates automatically when Paga confirms, even if the page is closed), 409 the amount paid differs (not applied; the team is alerted), 404 unknown reference or another merchant's. Safe to call repeatedly and from several places at once."
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_confirm_payment"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: "#/components/schemas/ConfirmPaymentRequest"
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/ConfirmSubscriptionPaymentResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Authentication required"
 *       202:
 *         description: "Not confirmed yet. data.status is pending; poll again every few seconds. Nothing is lost."
 *       404:
 *         description: "Unknown payment reference, or it belongs to another merchant"
 *       409:
 *         description: "The amount paid differs from the amount requested. Not applied; the team is alerted."
 *       503:
 *         description: "Payments are temporarily unavailable. Safe to retry."
 */
