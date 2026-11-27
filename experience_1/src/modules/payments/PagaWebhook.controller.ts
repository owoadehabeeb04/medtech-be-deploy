import { NextFunction, Request, Response } from "express";
import { safeNairaToKobo, verifyCheckoutCallback } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { DrugstorePayment } from "./DrugstorePayment.model";
import { DrugstorePaymentService, PAGA_PROVIDER, PaymentUnavailableError } from "./DrugstorePayment.service";
import { PaymentEventService } from "./PaymentEvent.service";

const ok = (res: Response, next: NextFunction, message: string) => {
	res.response = { message, statusCode: 200 };
	return next();
};

/**
 * Paga Checkout -> callback_url. Order of work: store first, then check the signature, then ask Paga whether the payment is
 * real, then apply it (once). We answer 200 as soon as the event is safely stored or deliberately ignored; a 5xx (our own
 * failure) makes Paga send it again.
 *
 * @swagger
 * /api/v1/main/payments/paga/webhook:
 *   post:
 *     summary: Paga Checkout webhook
 *     description: Called by Paga (not by the app) after a Checkout payment. Public; authenticated by the hash in the body (SHA-512 of amount + timeStamp + paymentReference + hash key). The event is stored, the payment is verified with Paga and its amount compared with what we expected, and only then is the wallet credited, once. Replies 200 once stored or deliberately ignored (including references that belong to the merchant service), 401 for a bad hash, and a 5xx only on our own failure so Paga retries.
 *     tags: [Payments]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               statusCode: { type: string, example: "0", description: "0 = success" }
 *               paymentReference: { type: string, example: "EXP-WF-3f9a1c0b7d2e4a65b8c1" }
 *               amount: { type: string, example: "5000.00" }
 *               currency: { type: string, example: "NGN" }
 *               timeStamp: { type: string }
 *               hash: { type: string }
 *     responses:
 *       200: { description: Stored (or ignored) }
 *       401: { description: Invalid hash }
 */
export const pagaWebhook = async (req: Request, res: Response, next: NextFunction) => {
	try {
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;
		const reference = typeof body.paymentReference === "string" ? body.paymentReference : null;
		const verdict = verifyCheckoutCallback(body, applicationConfig.paga!.hashKey);

		const { event, duplicate } = await PaymentEventService.record({
			provider: PAGA_PROVIDER,
			eventType: "checkout",
			dedupeKey: `${reference}:${body.statusCode}:${body.timeStamp}`,
			reference,
			payload: { ...body, hash: undefined }, // never keep the signature itself
			signatureValid: verdict.valid,
		});

		if (!verdict.valid) {
			res.response = { message: "Invalid signature", statusCode: 401 };
			return next();
		}
		if (duplicate && !PaymentEventService.shouldProcess(event)) return ok(res, next, "Already received");

		// The merchant service shares this Paga account (its references start with MER-); not ours to handle
		if (!reference || !reference.startsWith("EXP-")) {
			await PaymentEventService.markIgnored(event.id, "reference does not belong to this service");
			return ok(res, next, "Ignored");
		}

		// Only a success matters here. Anything else leaves the payment pending for the sweeper to resolve.
		if (String(body.statusCode) !== "0") {
			await PaymentEventService.markIgnored(event.id, `status ${body.statusCode}`);
			return ok(res, next, "Received");
		}

		const payment = await DrugstorePayment.findOne({ where: { reference, provider: PAGA_PROVIDER } });
		if (!payment) {
			await DrugstorePaymentService.recordUnmatched(reference, safeNairaToKobo(body.amount), "unknown_reference", { source: "webhook", eventId: event.id });
			await PaymentEventService.markIgnored(event.id, "no matching payment");
			return ok(res, next, "Received");
		}

		try {
			let paidKobo: number | null = null;
			let note = "";
			try {
				const check = await DrugstorePaymentService.check(payment);
				if (check.state === "paid") paidKobo = check.paidKobo;
				else note = check.state === "mismatch" ? "amount differs from what we expected (recorded)" : "Paga does not report it as paid yet";
			} catch (error) {
				if (!(error instanceof PaymentUnavailableError)) throw error;
				// Paga's verify is unavailable. Paga's docs call the signed callback "the one to trust", so a callback with a valid
				// signature is applied if the switch allows it; settle() still refuses any amount that differs from what we expected.
				if (!applicationConfig.payments!.trustSignedCallbackWhenVerifyUnavailable) throw error;
				paidKobo = safeNairaToKobo(body.amount);
				if (paidKobo === null) throw error;
				console.warn(`[Payments] verify unavailable; applying signed callback for ${reference}`);
			}

			if (paidKobo !== null) {
				await DrugstorePaymentService.settle(reference, { source: "webhook", paidKobo });
				await PaymentEventService.markProcessed(event.id);
			} else {
				await PaymentEventService.markIgnored(event.id, note);
			}
		} catch (error) {
			await PaymentEventService.markFailed(event.id, error);
			throw error;
		}

		return ok(res, next, "Webhook received");
	} catch (error) {
		return next(error);
	}
};
