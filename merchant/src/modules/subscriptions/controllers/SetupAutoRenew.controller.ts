import { Request, Response, NextFunction } from "express";
import { validateSchema } from "@medtech/utils";
import { SubscriptionMandateService } from "../SubscriptionMandate.service";
import { setupMandateSchema } from "../Subscription.schema";

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { user } = req.context;
    if (!user?.id) {
      res.status(401);
      res.response = { message: "Authentication required", statusCode: 401 };
      return next();
    }

    const { error, value } = validateSchema(setupMandateSchema, req.body);
    if (error) {
      res.status(400);
      res.response = { message: error, statusCode: 400 };
      return next();
    }
    const result = await SubscriptionMandateService.setup(String(user.id), value);

    res.status(200);
    res.response = { message: "Automatic renewal set-up started", statusCode: 200, data: result };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/subscriptions/auto-renew/setup:
 *   post:
 *     summary: "Set up automatic renewal (bank Direct Debit)"
 *     description: "Starts a bank Direct Debit mandate so the plan renews from the merchant's bank account. The response (data.activation) says what to do next: from the bank account entered, send the small activation amount (about 50 to 100 naira) to the account shown, using mobile banking, internet banking or a branch (USSD, ATM and POS do not count). The bank then approves it, which takes from a few hours to 7 days; data.status goes pending, then verified, then approved. Until approved, renewals use the pay link (POST /subscriptions/renew). Safe to repeat: if a mandate is already being set up or active, that one is returned. The full account number is sent to Paga once and never stored."
 *     operationId: "merchant_post_api_v1_merchant_subscriptions_auto_renew_setup"
 *     tags: ["Subscriptions"]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [bankId, accountNumber]
 *             properties:
 *               bankId: { type: string, description: "id from GET /subscriptions/auto-renew/banks" }
 *               accountNumber: { type: string, example: "0123456789", description: "10 digits" }
 *               address: { type: string, description: "Address registered with the bank. Defaults to the store address." }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *       400:
 *         description: "Invalid bank or account details, no address, or the Free plan"
 *       401:
 *         description: "Authentication required"
 *       503:
 *         description: "Payments are temporarily unavailable. Safe to retry."
 */
