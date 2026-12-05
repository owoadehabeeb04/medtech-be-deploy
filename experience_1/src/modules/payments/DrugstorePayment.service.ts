import crypto from "crypto";
import { Op, Transaction } from "sequelize";
import { PagaError, buildCheckoutLink, verifyCheckoutPayment } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { DrugstoreWallet } from "../drugstore/DrugstoreWallet.model";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";
import { DrugstoreOrder } from "../drugstore/DrugstoreOrder.model";
import { getPagaCheckoutConfig, PagaNotConfiguredError } from "../../service/Payments/PagaClients";
import { DrugstorePayment, PaymentPurpose } from "./DrugstorePayment.model";
import { UnmatchedPayment } from "./UnmatchedPayment.model";

export const PAGA_PROVIDER = "paga";
export const PAGA_WEBHOOK_PATH = "/api/v1/main/payments/paga/webhook";

/** Paga could not be reached or refused us. Never means "the payment failed": callers keep the payment pending. */
export class PaymentUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PaymentUnavailableError";
	}
}

export const UNAVAILABLE_MESSAGE = "Payments are temporarily unavailable. Please try again shortly.";

export type CheckResult = { state: "paid"; paidKobo: number } | { state: "waiting" } | { state: "mismatch"; paidKobo: number };

export type SettleResult =
	| { outcome: "unknown" }
	| { outcome: "already"; payment: DrugstorePayment }
	| { outcome: "mismatch"; payment: DrugstorePayment }
	| { outcome: "credited"; payment: DrugstorePayment; wallet: DrugstoreWallet; late: boolean }
	| { outcome: "order_paid"; payment: DrugstorePayment; order: DrugstoreOrder; late: boolean }
	| { outcome: "appointment_paid"; payment: DrugstorePayment; appointmentId: number; late: boolean }
	| { outcome: "package_paid"; payment: DrugstorePayment; purchaseId: string; late: boolean };

const REFERENCE_PREFIX: Record<PaymentPurpose, string> = { order: "EXP-OD-", wallet_funding: "EXP-WF-", appointment: "EXP-AP-", health_package: "EXP-HP-" };
export const referenceFor = (purpose: PaymentPurpose) => `${REFERENCE_PREFIX[purpose]}${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

export class DrugstorePaymentService {
	/**
	 * Start a wallet top-up on Paga. The pending payment is saved BEFORE the link exists, so a payment can never be made
	 * that we have no record of. Configuration is checked first so a misconfigured server does not leave junk rows behind.
	 */
	static async startWalletFunding(userId: number, amountNgn: number, email: string): Promise<ApiResponse> {
		let config;
		try {
			config = getPagaCheckoutConfig();
		} catch (error) {
			console.error("[Payments]", (error as Error).message);
			return { status: false, code: 503, message: UNAVAILABLE_MESSAGE };
		}

		const { payments } = applicationConfig;
		const amountKobo = Math.round(amountNgn * 100);
		const expiresAt = new Date(Date.now() + payments!.pendingExpiryMinutes * 60 * 1000);

		const payment = await DrugstorePayment.create({
			reference: referenceFor("wallet_funding"),
			purpose: "wallet_funding",
			userId,
			orderId: null,
			provider: PAGA_PROVIDER,
			amountKobo,
			status: "pending",
			late: false,
			expiresAt,
			metadata: { type: "wallet_funding" },
		});

		const authorizationUrl = buildCheckoutLink(config, {
			amountKobo,
			email,
			paymentReference: payment.reference,
			chargeUrl: payments!.returnUrl,
			callbackUrl: payments!.publicBaseUrl + PAGA_WEBHOOK_PATH,
		});

		return {
			status: true,
			code: 200,
			message: "Wallet funding initialized successfully",
			data: {
				reference: payment.reference,
				authorizationUrl,
				accessCode: null as string | null,
				amount: amountNgn,
				currency: "NGN",
				provider: PAGA_PROVIDER,
				expiresAt: expiresAt.toISOString(),
			},
		};
	}

	/**
	 * Record the payment attempt for an order. Called INSIDE the transaction that creates the order, so there is never an order
	 * without its payment row or a payment row without its order, and always before the Paga link exists.
	 */
	static async createOrderPayment(params: { reference: string; userId: number; orderId: string; amountKobo: number; method: string }, t: Transaction): Promise<DrugstorePayment> {
		const expiresAt = new Date(Date.now() + applicationConfig.payments!.pendingExpiryMinutes * 60 * 1000);
		return DrugstorePayment.create(
			{
				reference: params.reference,
				purpose: "order",
				userId: params.userId,
				orderId: params.orderId,
				provider: PAGA_PROVIDER,
				amountKobo: params.amountKobo,
				status: "pending",
				late: false,
				expiresAt,
				metadata: { type: "order", paymentMethod: params.method },
			},
			{ transaction: t }
		);
	}

	/** The Paga link for an order payment that is already saved. Card orders show only card; bank-transfer orders only transfer. */
	static orderCheckoutLink(payment: DrugstorePayment, email: string, method: "card" | "bank_transfer"): string {
		const { payments } = applicationConfig;
		return buildCheckoutLink(getPagaCheckoutConfig(), {
			amountKobo: payment.amountKobo,
			email,
			paymentReference: payment.reference,
			chargeUrl: payments!.returnUrl,
			callbackUrl: payments!.publicBaseUrl + PAGA_WEBHOOK_PATH,
			fundingSources: method === "bank_transfer" ? ["TRANSFER"] : ["CARD"],
		});
	}

	/** Called before an order is created: a server without Paga keys must refuse the checkout, not leave a half-made order. */
	static assertConfigured(): void {
		try {
			getPagaCheckoutConfig();
		} catch (error) {
			console.error("[Payments]", (error as Error).message);
			throw new PaymentUnavailableError((error as Error).message);
		}
	}

	/**
	 * Ask Paga whether this payment was really paid. Runs OUTSIDE any database lock (it is a network call).
	 * "waiting" covers pending AND "unknown to Paga": never a failure. A paid amount that differs from the expected one is
	 * recorded for review and never applied. Throws PaymentUnavailableError if Paga cannot be asked.
	 */
	static async check(payment: DrugstorePayment): Promise<CheckResult> {
		let verification;
		try {
			verification = await verifyCheckoutPayment(getPagaCheckoutConfig(), { paymentReference: payment.reference, amountKobo: payment.amountKobo });
		} catch (error) {
			if (error instanceof PagaNotConfiguredError || error instanceof PagaError) {
				console.error("[Payments] Paga verify unavailable:", (error as Error).message);
				throw new PaymentUnavailableError((error as Error).message);
			}
			throw error;
		}

		if (verification.status !== "success") return { state: "waiting" };

		if (verification.paidAmountKobo !== null && verification.paidAmountKobo !== payment.amountKobo) {
			await this.recordUnmatched(payment.reference, verification.paidAmountKobo, "amount_mismatch", {
				expectedKobo: payment.amountKobo,
				paidKobo: verification.paidAmountKobo,
				source: "verify",
			});
			return { state: "mismatch", paidKobo: verification.paidAmountKobo };
		}
		return { state: "paid", paidKobo: payment.amountKobo };
	}

	/**
	 * THE settlement function: confirm, webhook and sweeper all call it, and nothing else may credit money.
	 *
	 * Lock order everywhere is: payment row -> order row -> wallet row. In ONE database transaction it locks the payment row,
	 * re-reads its status inside the lock, and applies the money only on the first success (a success is terminal). The wallet
	 * transaction's reference is unique, so even a bug here could not credit the same payment twice: the database refuses.
	 */
	static async settle(reference: string, options: { source: "confirm" | "webhook" | "sweeper"; paidKobo: number }): Promise<SettleResult> {
		const sequelize = DrugstorePayment.sequelize;
		if (!sequelize) throw new Error("Database not initialized");

		const result = await sequelize.transaction(async (t): Promise<SettleResult> => {
			const payment = await DrugstorePayment.findOne({ where: { reference }, transaction: t, lock: true });
			if (!payment) return { outcome: "unknown" };
			if (payment.status === "success") return { outcome: "already", payment };

			if (options.paidKobo !== payment.amountKobo) return { outcome: "mismatch", payment };

			// Money arriving after we gave up (expired / cancelled) is still applied, and flagged as late
			const late = payment.status !== "pending";

			// A consultation payment books its appointment (or, if the time is no longer available, goes to the wallet)
			if (payment.purpose === "appointment") {
				const { AppointmentPaymentService } = await import("../appointment/AppointmentPayment.service");
				return AppointmentPaymentService.applyExternalPayment(payment, options, late, t);
			}

			// A health package payment hands the package over (or goes to the wallet if the purchase is no longer waiting)
			if (payment.purpose === "health_package") {
				const { HealthPackagesService } = await import("../health_packages/HealthPackages.service");
				return HealthPackagesService.applyExternalPayment(payment, options, late, t);
			}

			// An order payment goes to its order only while that order is still waiting for this very payment. If the order was
			// cancelled (or paid some other way) the money is kept safe in the customer's wallet instead, flagged late.
			if (payment.purpose === "order" && payment.orderId) {
				const order = await DrugstoreOrder.findOne({ where: { id: payment.orderId }, transaction: t, lock: true });
				const waiting = order && order.paymentStatus === "pending" && order.deliveryStatus !== "cancelled" && order.paymentReference === payment.reference;
				if (order && waiting) {
					const { DrugstoreService } = await import("../drugstore/Drugstore.service");
					await DrugstoreService.markOrderPaidByPayment(order, payment.reference, options.paidKobo, t);
					await payment.update(
						{ status: "success", appliedAs: "order_paid", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source },
						{ transaction: t }
					);
					return { outcome: "order_paid", payment, order, late };
				}
				return this.creditWallet(payment, options, true, t);
			}

			return this.creditWallet(payment, options, late, t);
		});

		if (result.outcome === "order_paid") {
			// The order is saved as paid and queued for the pharmacy; push it now rather than waiting for the worker
			const { DrugstoreService } = await import("../drugstore/Drugstore.service");
			void DrugstoreService.processPendingSyncEvents();
		}
		if (result.outcome === "mismatch") {
			await this.recordUnmatched(reference, options.paidKobo, "amount_mismatch", { expectedKobo: result.payment.amountKobo, paidKobo: options.paidKobo, source: options.source });
		}
		return result;
	}

	/** Put the money in the customer's wallet (top-ups, and order payments that arrived after their order was cancelled). */
	static async creditWallet(payment: DrugstorePayment, options: { source: "confirm" | "webhook" | "sweeper"; paidKobo: number }, late: boolean, t: Transaction): Promise<SettleResult> {
		const wallet = await this.lockWallet(payment.userId, t);

		// Defence in depth: if this reference was already credited, repair the payment row and do not credit again
		const existing = await DrugstoreWalletTransaction.findOne({ where: { reference: payment.reference }, transaction: t });
		if (existing) {
			await payment.update(
				{ status: "success", appliedAs: "wallet_credit", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source },
				{ transaction: t }
			);
			return { outcome: "already", payment };
		}

		const forOrder = payment.purpose === "order";
		const forAppointment = payment.purpose === "appointment";
		const newBalance = wallet.balance + payment.amountKobo;
		await wallet.update({ balance: newBalance }, { transaction: t });
		await DrugstoreWalletTransaction.create(
			{
				walletId: wallet.id,
				type: "credit",
				amount: payment.amountKobo,
				balanceAfter: newBalance,
				reference: payment.reference,
				kind: forOrder ? "order_refund" : payment.purpose === "health_package" ? "health_package_refund" : forAppointment ? "consultation_refund" : "topup",
				description: forOrder
					? "Payment for an order that was no longer waiting, returned to your wallet"
					: payment.purpose === "health_package"
						? "Payment for a health package that could not be completed, returned to your wallet"
						: forAppointment
						? "Payment for an appointment that could not be booked, returned to your wallet"
						: late
						? "Wallet top-up via Paga (payment received late)"
						: "Wallet top-up via Paga",
				orderId: null,
				appointmentId: forAppointment ? Number((payment.metadata as any)?.appointmentId) || null : null,
			},
			{ transaction: t }
		);
		await payment.update(
			{ status: "success", appliedAs: "wallet_credit", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source },
			{ transaction: t }
		);
		return { outcome: "credited", payment, wallet, late };
	}

	/**
	 * The wallet row, locked for this transaction. Creating a missing wallet is race-safe: two requests creating it at once both end up
	 * with the same row (the loser's insert fails inside a savepoint, so it does not poison the outer transaction).
	 */
	static async lockWallet(userId: number, t: Transaction): Promise<DrugstoreWallet> {
		const sequelize = DrugstoreWallet.sequelize!;
		let wallet = await DrugstoreWallet.findOne({ where: { userId }, transaction: t, lock: true });
		if (wallet) return wallet;

		try {
			await sequelize.transaction({ transaction: t }, async (savepoint) => {
				await DrugstoreWallet.create({ userId, balance: 0, currency: "NGN" }, { transaction: savepoint });
			});
		} catch (error: any) {
			if (error?.name !== "SequelizeUniqueConstraintError") throw error;
		}

		wallet = await DrugstoreWallet.findOne({ where: { userId }, transaction: t, lock: true });
		if (!wallet) throw new Error("Wallet could not be created");
		return wallet;
	}

	/** Keep a record of money we could not apply, so it is never silently lost. Recorded once per reference and reason. */
	static async recordUnmatched(reference: string | null, amountKobo: number | null, reason: string, payload: Record<string, unknown>): Promise<void> {
		if (reference) {
			const existing = await UnmatchedPayment.findOne({ where: { provider: PAGA_PROVIDER, reference, reason } });
			if (existing) return;
		}
		await UnmatchedPayment.create({ provider: PAGA_PROVIDER, reference, amountKobo, reason, payload });
		console.error(`[Payments] Unmatched Paga payment (${reason}) reference=${reference} amountKobo=${amountKobo}`);
	}

	/** Give up waiting for a payment. Only a payment that is still pending can expire (decided by the database, in one statement). */
	static async expire(payment: DrugstorePayment): Promise<boolean> {
		const [changed] = await DrugstorePayment.update({ status: "expired" }, { where: { id: payment.id, status: "pending", expiresAt: { [Op.lt]: new Date() } } });
		return changed > 0;
	}
}
