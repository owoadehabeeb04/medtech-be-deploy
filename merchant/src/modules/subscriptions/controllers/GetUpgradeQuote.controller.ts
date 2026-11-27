import { Request, Response, NextFunction } from "express";
import { validateSchema } from "@medtech/utils";
import { SubscriptionBilling } from "../SubscriptionBilling.service";
import { quoteQuerySchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;
    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(quoteQuerySchema, req.query);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }
    const result = await SubscriptionBilling.quote(String(user.id), value.planId);

    res.status(200);
    res.response = { message: "Price calculated", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/quote:
 *   get:
 *     summary: "Price of a plan change"
 *     description: "What the merchant would pay right now to move to this plan. From Free: the full plan price. From a paid plan (upgrade): only the price difference for the days left in the current period, and the renewal date does not change (example: Bronze 5,000 to Gold 15,000 with 10 of 30 days left = 3,333.33). Calculated on the server; nothing is saved or charged. The amount charged later is the one the server calculates when the payment starts, never a value sent by the app."
 *     operationId: "merchant_get_api_v1_merchant_subscriptions_quote"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: planId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       400:
 *         description: "Invalid plan, not an upgrade, or the billing period has ended (renew first)"
 *       401:
 *         description: "Authentication required"
 *       404:
 *         description: "Plan not available"
 */
