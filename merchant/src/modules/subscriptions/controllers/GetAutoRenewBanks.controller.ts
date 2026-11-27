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

    const result = await SubscriptionMandateService.listBanks();

    res.status(200);
    res.response = { message: "Banks retrieved", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/auto-renew/banks:
 *   get:
 *     summary: "Banks for automatic renewal"
 *     description: "Banks the merchant can pick for bank Direct Debit. Send the chosen id as bankId when setting up automatic renewal."
 *     operationId: "merchant_get_api_v1_merchant_subscriptions_auto_renew_banks"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       401:
 *         description: "Authentication required"
 *       503:
 *         description: "Bank list unavailable. Safe to retry."
 */
