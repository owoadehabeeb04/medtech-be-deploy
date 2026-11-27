import { Request, Response, NextFunction } from "express";
import { validateSchema } from "@medtech/utils";
import { SubscriptionMandateService } from "../SubscriptionMandate.service";
import { Subscription } from "../Subscription.model";
import { HttpException } from "@medtech/utils";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;
    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const subscription = await Subscription.findOne({ where: { merchantId: String(user.id) } });
    if (!subscription) throw new HttpException(404, "No subscription found.");
    const closed = await SubscriptionMandateService.disableForSubscription(subscription.id);
    const result = { disconnected: closed > 0 };

    res.status(200);
    res.response = { message: "Bank account disconnected", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/auto-renew/disconnect:
 *   post:
 *     summary: "Disconnect the bank account"
 *     description: "Stops the bank Direct Debit. Nothing can be charged from the moment this succeeds. Renewal then uses the pay link unless a new bank account is connected. (To switch renewal off completely, use PATCH /subscriptions/auto-renew, which also disconnects the bank.)"
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_auto_renew_disconnect"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       401:
 *         description: "Authentication required"
 */
