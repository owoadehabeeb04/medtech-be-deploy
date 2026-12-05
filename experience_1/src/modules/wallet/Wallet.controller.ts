import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { PageQuerySchema } from "../finances/Finances.schema";
import { asResponse } from "../finances/FinanceError";
import { WalletViewService } from "./WalletView.service";

const me = (req: any) => req.context.user.id as number;

/**
 * @swagger
 * /api/v1/main/wallet:
 *   get:
 *     summary: My Wallet (balance card and Recent Transactions)
 *     description: >
 *       balanceKobo is the spending balance in kobo. recent is the latest 5 lines, in the same shape as the history. voucherEnabled is false until vouchers exist,
 *       so the Apply Voucher button can be hidden. To top up, use GET /wallet/topup/options, then POST /drugstore/wallet/fund and POST /drugstore/wallet/confirm-funding.
 *     tags: [Wallet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string, example: "Wallet retrieved successfully" }
 *                 data:
 *                   type: object
 *                   properties:
 *                     currency: { type: string, example: "NGN" }
 *                     balanceKobo: { type: integer, example: 2000000 }
 *                     voucherEnabled: { type: boolean, example: false }
 *                     recent: { type: array, items: { $ref: '#/components/schemas/WalletLine' } }
 */
export const getWallet: RequestHandler = async (req, res, next) => respond(req, res, next, WalletViewService.summary(me(req)), "W01");

/**
 * @swagger
 * components:
 *   schemas:
 *     WalletLine:
 *       type: object
 *       properties:
 *         id: { type: string }
 *         kind: { type: string, enum: [topup, consultation_fee, consultation_refund, order_payment, order_refund, health_package, health_package_refund, other] }
 *         title: { type: string, example: "Consultation fee" }
 *         subtitle: { type: string, nullable: true, example: "Dr Barry Allen" }
 *         direction: { type: string, enum: [credit, debit], description: "credit is money in (shown with +), debit is money out" }
 *         amountKobo: { type: integer, example: 200000, description: "Always positive" }
 *         createdAt: { type: string, example: "2026-12-02T17:34:00.000Z", description: "Show in the phone's own time zone" }
 *         localDate: { type: string, example: "2026-12-02", description: "The day in Africa/Lagos" }
 *         group: { type: string, enum: [today, yesterday, older], description: "Which heading it belongs under, worked out in Africa/Lagos" }
 *         image: { type: string, nullable: true, description: "The doctor's photo or the item's picture" }
 *         appointmentId: { type: integer, nullable: true }
 *         orderId: { type: string, nullable: true }
 */

/**
 * @swagger
 * /api/v1/main/wallet/transactions:
 *   get:
 *     summary: Transaction History (Today, Yesterday, Older) and search
 *     description: Newest first, cursor paging. Group the items by their group field to draw the headings. q matches the line text, the doctor's name or an item name. A cursor only works with the same q.
 *     tags: [Wallet]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 60 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: "{ items: [WalletLine], nextCursor }"
 *       400: { description: Bad cursor or query, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getWalletTransactions: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(PageQuerySchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asResponse(() => WalletViewService.transactions(me(req), query)), "W02");
};

/**
 * @swagger
 * /api/v1/main/wallet/topup/options:
 *   get:
 *     summary: Top Up Wallet and Payment screens (amount buttons, limits, payment methods)
 *     description: >
 *       presetsKobo are the amount buttons. minKobo and maxKobo are the limits for the typed amount. methods lists how the patient can pay:
 *       paga_checkout opens Paga's page where the patient chooses card or bank transfer. savedCards are cards saved before the move to Paga; they are listed with usable false because Paga cannot charge them yet, so do not offer them as a way to pay.
 *       payForMe.available is false until that feature exists.
 *       To pay, call POST /drugstore/wallet/fund with amountNgn (the limits above, in naira), open the authorizationUrl, then call POST /drugstore/wallet/confirm-funding with the reference when the patient returns.
 *     tags: [Wallet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     presetsKobo: { type: array, items: { type: integer }, example: [500000, 1000000, 1500000, 2000000, 5000000, 10000000] }
 *                     minKobo: { type: integer, example: 10000 }
 *                     maxKobo: { type: integer, example: 100000000 }
 *                     methods: { type: array, items: { type: object, properties: { key: { type: string }, label: { type: string }, available: { type: boolean } } } }
 *                     savedCards: { type: array, items: { type: object, properties: { id: { type: string }, last4: { type: string }, cardType: { type: string }, bank: { type: string }, usable: { type: boolean } } } }
 *                     payForMe: { type: object, properties: { available: { type: boolean } } }
 */
export const getTopUpOptions: RequestHandler = async (req, res, next) => respond(req, res, next, WalletViewService.topUpOptions(me(req)), "W03");
