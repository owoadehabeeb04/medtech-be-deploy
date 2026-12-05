import { RequestHandler } from "express";
import { respond } from "../availability/Availability.controller";
import { IdempotencyService } from "../payments/Idempotency.service";
import { DoctorWithdrawalService } from "./DoctorWithdrawal.service";
import { asResponse } from "./FinanceError";
import { FinancesService } from "./Finances.service";
import { BankQuerySchema, PageQuerySchema, QuoteWithdrawalSchema, WithdrawSchema } from "./Finances.schema";
import { PagaBanksService } from "./PagaBanks.service";

const me = (req: any) => req.context.user.id as number;

/**
 * @swagger
 * /api/v1/main/doctor/finances:
 *   get:
 *     summary: My Wallet for the doctor (balance card and Recent Transactions)
 *     description: >
 *       availableKobo is what can be withdrawn right now. pendingKobo is money earned from completed consultations that is still inside the
 *       holding period (24 hours by default); it becomes available by itself. canWithdraw is false with a plain reason when a withdrawal is already being processed or nothing is available.
 *       recent is the latest 5 lines, in the same shape as the transactions list. Money is in kobo (integers).
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string, example: "Finances retrieved successfully" }
 *                 data:
 *                   type: object
 *                   properties:
 *                     currency: { type: string, example: "NGN" }
 *                     availableKobo: { type: integer, example: 6500000 }
 *                     pendingKobo: { type: integer, example: 450000 }
 *                     pendingCount: { type: integer, example: 1 }
 *                     nextReleaseAt: { type: string, nullable: true, example: "2026-12-08T10:00:00.000Z" }
 *                     canWithdraw: { type: boolean }
 *                     reason: { type: string, nullable: true }
 *                     recent: { type: array, items: { $ref: '#/components/schemas/DoctorLedgerItem' } }
 */
export const getFinances: RequestHandler = async (req, res, next) => respond(req, res, next, FinancesService.summary(me(req)), "F01");

/**
 * @swagger
 * components:
 *   schemas:
 *     DoctorLedgerItem:
 *       type: object
 *       properties:
 *         id: { type: integer, example: 41 }
 *         kind: { type: string, enum: [earning, withdrawal, withdrawal_fee, withdrawal_refund] }
 *         title: { type: string, example: "Abdul Sanni Consultation fee" }
 *         counterpartyName: { type: string, nullable: true, example: "Abdul Sanni", description: "The patient, for a consultation fee" }
 *         counterpartyImage: { type: string, nullable: true }
 *         direction: { type: string, enum: [credit, debit] }
 *         amountKobo: { type: integer, example: 450000, description: "Always positive, use direction for the sign" }
 *         balanceAfterKobo: { type: integer }
 *         appointmentId: { type: integer, nullable: true }
 *         withdrawalId: { type: string, nullable: true }
 *         createdAt: { type: string, example: "2026-12-02T17:02:40.000Z" }
 *     DoctorWithdrawal:
 *       type: object
 *       properties:
 *         id: { type: string }
 *         reference: { type: string, example: "EXP-WD-3f9a1c0b7d2e4a65b8c1" }
 *         transactionId: { type: string, description: "The Transaction ID to show on the confirmation screen" }
 *         status: { type: string, enum: [pending, success, failed] }
 *         amountKobo: { type: integer, example: 10000000, description: "What the bank receives" }
 *         feeKobo: { type: integer, example: 5375, description: "Paga fee plus VAT, charged on top" }
 *         totalKobo: { type: integer, description: "What left the wallet" }
 *         beneficiaryName: { type: string, example: "Tamara Ike" }
 *         bankName: { type: string, example: "Access Bank" }
 *         accountNumber: { type: string, example: "0724568790" }
 *         createdAt: { type: string }
 *         settledAt: { type: string, nullable: true }
 *         failureReason: { type: string, nullable: true }
 */

/**
 * @swagger
 * /api/v1/main/doctor/finances/transactions:
 *   get:
 *     summary: Transaction history and search (the "View History" screen)
 *     description: Newest first, cursor paging. q searches the line text (patient name, "Withdrawal to ..."). Send nextCursor as cursor for the next page; null means the end. A cursor only works with the same q.
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 60 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: "{ items: [DoctorLedgerItem], nextCursor }"
 *       400: { description: Bad cursor or query, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getTransactions: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(PageQuerySchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asResponse(() => FinancesService.transactions(me(req), query)), "F02");
};

/**
 * @swagger
 * /api/v1/main/doctor/finances/banks:
 *   get:
 *     summary: Banks for the "Select a Bank" sheet
 *     description: The list comes from Paga and is cached, so it is cheap to call. q filters by name (the search box). id is Paga's bank id, send it back as bankId. 503 UNAVAILABLE when payouts are not set up or Paga cannot be reached.
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 60 } }
 *     responses:
 *       200:
 *         description: "{ items: [{ id, name }] }"
 *       503: { description: UNAVAILABLE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getBanks: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(BankQuerySchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asResponse(async () => ({ status: true, code: 200, message: "Banks retrieved successfully", data: { items: await PagaBanksService.search(query.q) } })), "F03");
};

/**
 * @swagger
 * /api/v1/main/doctor/finances/withdrawals/quote:
 *   post:
 *     summary: Check the account and see the cost before withdrawing
 *     description: >
 *       Call when the doctor has entered the amount, bank and account number. Paga looks the account up, so beneficiaryName is the name the
 *       bank holds (show it for the doctor to confirm). The fee is charged on top: the bank receives amountKobo, the wallet pays totalKobo.
 *       sufficient says whether availableKobo covers totalKobo. Moves no money.
 *       Errors have a stable errorCode suffix: INVALID_AMOUNT, INVALID_ACCOUNT_NUMBER, UNKNOWN_BANK, INVALID_ACCOUNT, NAME_MISMATCH (the account is not in the doctor's own name), UNAVAILABLE.
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amountKobo, bankId, accountNumber]
 *             properties:
 *               amountKobo: { type: integer, example: 10000000 }
 *               bankId: { type: string, description: "The id from GET /doctor/finances/banks" }
 *               accountNumber: { type: string, example: "0724568790" }
 *     responses:
 *       200:
 *         description: "{ amountKobo, feeKobo, totalKobo, availableKobo, sufficient, bank, accountNumber, beneficiaryName }"
 *       400: { description: Rejected, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: UNAVAILABLE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const quoteWithdrawal: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(QuoteWithdrawalSchema, req.body, next);
	if (!payload) return;
	return respond(req, res, next, asResponse(async () => ({ status: true, code: 200, message: "Withdrawal quote", data: DoctorWithdrawalService.describeQuote(await DoctorWithdrawalService.quote(me(req), payload)) })), "F04");
};

/**
 * @swagger
 * /api/v1/main/doctor/finances/withdrawals:
 *   post:
 *     summary: Withdraw money to a bank account (the "Withdraw Money" button)
 *     description: >
 *       Send an Idempotency-Key header (a new UUID per attempt) so a double tap or retry cannot withdraw twice. The wallet is debited at once and
 *       Paga is asked to send the money. 200 with status success means it was sent. 202 with status pending means it is on its way: show "being processed"
 *       and read GET /doctor/finances/withdrawals/{id} later (the server also finishes it by itself and emails the doctor).
 *       Send acceptedTotalKobo from the quote: if the fee changed since, you get 409 COST_CHANGED with the new total. Only one withdrawal can be in progress at a time (409 WITHDRAWAL_IN_PROGRESS).
 *       Other errors: 400 INSUFFICIENT_BALANCE (with availableKobo and totalKobo), INVALID_ACCOUNT, NAME_MISMATCH, UNKNOWN_BANK, INVALID_AMOUNT; 503 UNAVAILABLE (nothing was charged).
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: header, name: Idempotency-Key, required: false, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amountKobo, bankId, accountNumber]
 *             properties:
 *               amountKobo: { type: integer, example: 10000000 }
 *               bankId: { type: string }
 *               accountNumber: { type: string, example: "0724568790" }
 *               acceptedTotalKobo: { type: integer, example: 10005375 }
 *     responses:
 *       200:
 *         description: Sent
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data: { $ref: '#/components/schemas/DoctorWithdrawal' }
 *       202: { description: "Queued, the same body with status pending" }
 *       400: { description: Rejected, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: COST_CHANGED or WITHDRAWAL_IN_PROGRESS, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       503: { description: UNAVAILABLE, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const createWithdrawal: RequestHandler = async (req, res, next) => {
	const payload = req.context.validateSchema(WithdrawSchema, req.body, next);
	if (!payload) return;
	const doctorId = me(req);
	return respond(
		req,
		res,
		next,
		asResponse(() => IdempotencyService.runApi(`exp:${doctorId}:doctor-withdraw`, req.get("Idempotency-Key"), req.body, () => asResponse(() => DoctorWithdrawalService.withdraw(doctorId, payload)))),
		"F05"
	);
};

/**
 * @swagger
 * /api/v1/main/doctor/finances/withdrawals:
 *   get:
 *     summary: My withdrawals, newest first
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: "{ items: [DoctorWithdrawal], nextCursor }"
 */
export const listWithdrawals: RequestHandler = async (req, res, next) => {
	const query = req.context.validateSchema(PageQuerySchema, req.query, next);
	if (!query) return;
	return respond(req, res, next, asResponse(() => FinancesService.withdrawals(me(req), query)), "F06");
};

/**
 * @swagger
 * /api/v1/main/doctor/finances/withdrawals/{id}:
 *   get:
 *     summary: One withdrawal (the "Withdrawal Confirmation" screen)
 *     description: Transaction ID, beneficiary, date, time and amount are all in the body. status is pending until the bank confirms; a failed withdrawal has already been returned to the wallet.
 *     tags: [Doctor Finances]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data: { $ref: '#/components/schemas/DoctorWithdrawal' }
 *       404: { description: Not found, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const getWithdrawal: RequestHandler = async (req, res, next) => respond(req, res, next, asResponse(() => FinancesService.withdrawal(me(req), String(req.params.id))), "F07");
