import { Request, Response, NextFunction } from "express";
import { validateSchema } from "@medtech/utils";
import { SubscriptionMandateService } from "../SubscriptionMandate.service";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;
    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const result = await SubscriptionMandateService.current(String(user.id));

    res.status(200);
    res.response = { message: "Automatic renewal status retrieved", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/auto-renew:
 *   get:
 *     summary: "Automatic renewal status"
 *     description: "State of the bank Direct Debit mandate (pending, verified, approved, rejected, disabled or expired), with the activation instructions while the bank has not approved yet. data is null if the merchant never set it up. A waiting mandate is re-checked with Paga at most once a minute."
 *     operationId: "merchant_get_api_v1_merchant_subscriptions_auto_renew"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       401:
 *         description: "Authentication required"
 */
