import { RequestHandler } from "express";
import Joi from "joi";
import { respond } from "../availability/Availability.controller";
import { HealthPackagesService } from "./HealthPackages.service";

const PurchaseSchema = Joi.object({ method: Joi.string().valid("wallet", "card", "bank_transfer").required() });

/**
 * @swagger
 * /api/v1/main/health-packages:
 *   get:
 *     summary: Browse health packages (the "Health Packages" screen)
 *     description: >
 *       Active packages of consultants who are listed. Cursor paging (nextCursor, null at the end). sort is default (newest first), price_asc or price_desc.
 *       Send doctorId to see one consultant's packages ("View all" on the consultant page). total is cached for a minute.
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: sort, schema: { type: string, enum: [default, price_asc, price_desc] } }
 *       - { in: query, name: doctorId, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     items:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id: { type: integer }
 *                           title: { type: string, example: "Cold Remedies" }
 *                           priceKobo: { type: integer, example: 200000 }
 *                           coverImageUrl: { type: string, nullable: true }
 *                           soldCount: { type: integer, example: 23 }
 *                           consultant: { type: object, properties: { doctorId: { type: integer }, name: { type: string } } }
 *                     nextCursor: { type: string, nullable: true }
 *                     total: { type: integer, example: 9 }
 *       400: { description: "Bad sort, doctorId or cursor", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listHealthPackages: RequestHandler = async (req, res, next) => respond(req, res, next, HealthPackagesService.list(req.query as any), "H01");

/**
 * @swagger
 * /api/v1/main/health-packages/{id}:
 *   get:
 *     summary: One health package (the package page)
 *     description: Includes the description, how many have been sold ("23 copies sold") and whether the caller already bought it (purchased, purchaseId). The file itself is only given after buying, in the purchase.
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: "Package card fields plus description, purchased, purchaseId" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getHealthPackage: RequestHandler = async (req, res, next) => respond(req, res, next, HealthPackagesService.detail(req.context.user.id, Number(req.params.id)), "H02");

/**
 * @swagger
 * /api/v1/main/health-packages/{id}/purchase:
 *   post:
 *     summary: Buy a health package ("Buy Now")
 *     description: >
 *       method wallet pays at once (402 INSUFFICIENT_BALANCE with balanceKobo and requiredKobo if not enough) and returns the purchase (the "Order Confirmation" screen: code, title, amount, paidAt).
 *       method card or bank_transfer returns authorizationUrl; open it in the in-app browser, then call POST /health-packages/purchases/{purchaseId}/confirm when the patient returns.
 *       The package price is copied when buying starts, so the doctor changing it later does not change this purchase. A package can be bought once (409 ALREADY_PURCHASED). Repeating the call is safe.
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [method]
 *             properties:
 *               method: { type: string, enum: [wallet, card, bank_transfer] }
 *     responses:
 *       200: { description: "wallet: { purchaseId, code, status, amountKobo, method, walletBalanceKobo }. card/bank_transfer: { purchaseId, reference, authorizationUrl, amountKobo, provider, method, expiresAt }" }
 *       400: { description: "Bad method, own package, or no email for card/transfer", content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       402: { description: INSUFFICIENT_BALANCE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       404: { description: Package not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: ALREADY_PURCHASED or NOT_PURCHASABLE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: Payments temporarily unavailable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const purchaseHealthPackage: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(PurchaseSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, HealthPackagesService.purchase(req.context.user.id, Number(req.params.id), payload.method), "H03");
};

/**
 * @swagger
 * /api/v1/main/health-packages/purchases/{purchaseId}/confirm:
 *   post:
 *     summary: Check a card or transfer payment after the patient comes back
 *     description: Asks Paga. paid false means not confirmed yet (try again shortly). The purchase is also completed by Paga's own notification and a background check.
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: purchaseId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ paid, status }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: Payments temporarily unavailable, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const confirmHealthPackagePurchase: RequestHandler = async (req, res, next) => respond(req, res, next, HealthPackagesService.confirm(req.context.user.id, String(req.params.purchaseId)), "H04");

/**
 * @swagger
 * /api/v1/main/health-packages/mine:
 *   get:
 *     summary: Packages I have bought
 *     description: Newest first, cursor paging. attachmentUrl is the file to open or download.
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "{ items: [{ id, code, status, package, consultant, amountKobo, paidAt, attachmentUrl }], nextCursor }" }
 *       400: { description: Bad cursor, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const listMyHealthPackages: RequestHandler = async (req, res, next) => respond(req, res, next, HealthPackagesService.listMine(req.context.user.id, req.query as any), "H05");

/**
 * @swagger
 * /api/v1/main/health-packages/purchases/{purchaseId}:
 *   get:
 *     summary: One purchase (the "Order Confirmation" details)
 *     description: Order ID (code), item, purchase date and time, amount paid. Only the buyer can open it (404 for anyone else).
 *     tags: [Health Packages]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: purchaseId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ id, code, status, package, consultant, amountKobo, paidAt, attachmentUrl }" }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getHealthPackagePurchase: RequestHandler = async (req, res, next) => respond(req, res, next, HealthPackagesService.purchaseDetail(req.context.user.id, String(req.params.purchaseId)), "H06");
