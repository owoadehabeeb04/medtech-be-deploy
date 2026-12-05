import crypto from "crypto";
import { Op } from "sequelize";
import { DrugstoreOrder } from "../drugstore/DrugstoreOrder.model";
import { DrugstoreOrderStatusHistory } from "../drugstore/DrugstoreOrderStatusHistory.model";
import { DrugstoreSyncEvent } from "../drugstore/DrugstoreSyncEvent.model";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";
import { DrugstorePayment } from "./DrugstorePayment.model";
import { DrugstoreRefund, RefundActor, RefundReason } from "./DrugstoreRefund.model";
import { DrugstorePaymentService } from "./DrugstorePayment.service";

const REASON_TEXT: Record<RefundReason, string> = {
	sync_failed: "the pharmacy could not accept your order",
	merchant_cancelled: "the pharmacy cancelled your order",
	customer_cancelled: "you cancelled your order",
	out_of_stock_item: "an item was not available",
	dispute: "a problem with your order was resolved in your favour",
	duplicate_payment: "a duplicate payment was returned",
	goodwill: "a goodwill credit from Meditech support",
	chargeback: "a chargeback was applied",
	appointment_cancelled_by_patient: "you cancelled your appointment",
	appointment_declined: "the consultant could not take your appointment",
	appointment_cancelled_by_doctor: "the consultant cancelled your appointment",
	appointment_not_answered: "the consultant did not respond in time",
	appointment_slot_unavailable: "the time you paid for was no longer available",
};

// Reasons that end the order (the order is cancelled when it is refunded in full)
const CANCELLING_REASONS: RefundReason[] = ["sync_failed", "merchant_cancelled", "customer_cancelled"];

export type RefundOutcome =
	| { outcome: "refunded"; refund: DrugstoreRefund }
	| { outcome: "already"; refund: DrugstoreRefund | null }
	| { outcome: "not_found" }
	| { outcome: "not_refundable"; message: string };

export interface RefundOrderInput {
	orderId: string;
	reason: RefundReason;
	note?: string | null;
	actorType: RefundActor;
	actorId?: string | null;
	/** Defaults to `order:<orderId>:<reason>`. An admin action sends its own key (an idempotency key) so two clicks refund once. */
	triggerKey?: string;
	/** Defaults to everything still refundable. A smaller amount is a partial refund (only for orders already sent to the pharmacy). */
	amountKobo?: number;
}

/**
 * THE refund function: every cause of a refund (failed pharmacy sync, pharmacy cancel, customer cancel, admin) comes through here and
 * nothing else may return a customer's money.
 *
 * In ONE database transaction it locks the order, checks that the order really holds paid money that is not yet returned, refunds it to the
 * customer's wallet (instant), records the refund, updates the order and its history, and stops any send to the pharmacy that has not happened.
 * Lock order is the same as settle(): order row -> wallet row. The refund's unique trigger_key and the wallet transaction's unique reference
 * make a double refund impossible even if this code were called twice at once.
 */
export class DrugstoreRefundService {
	static async refundOrder(input: RefundOrderInput): Promise<RefundOutcome> {
		const sequelize = DrugstoreOrder.sequelize;
		if (!sequelize) throw new Error("Database not initialized");
		const triggerKey = input.triggerKey || `order:${input.orderId}:${input.reason}`;

		try {
			return await sequelize.transaction(async (t): Promise<RefundOutcome> => {
				const repeated = await DrugstoreRefund.findOne({ where: { triggerKey }, transaction: t });
				if (repeated) return { outcome: "already", refund: repeated };

				const order = await DrugstoreOrder.findOne({ where: { id: input.orderId }, transaction: t, lock: true });
				if (!order) return { outcome: "not_found" };

				// Refunds made before refund records existed (a wallet refund after a failed pharmacy sync)
				if (order.paymentReference) {
					const legacy = await DrugstoreWalletTransaction.findOne({ where: { reference: `refund_${order.paymentReference}` }, transaction: t });
					if (legacy) return { outcome: "already", refund: null };
				}

				if (order.paymentMethod === "pay_in_store") {
					return { outcome: "not_refundable", message: "This order was paid in store, so no money went through the app." };
				}
				if (order.paymentStatus !== "paid" && order.paymentStatus !== "partially_refunded") {
					return { outcome: "not_refundable", message: "This order has no paid money to refund." };
				}
				if (order.deliveryStatus === "delivered" && CANCELLING_REASONS.includes(input.reason)) {
					return { outcome: "not_refundable", message: "This order was already delivered. A refund needs a support review." };
				}

				const paidKobo = Math.round(Number(order.totalAmount) * 100);
				const returned = Number(
					(await DrugstoreRefund.sum("amountKobo", { where: { orderId: order.id, status: { [Op.in]: ["completed", "pending_external"] } }, transaction: t })) || 0
				);
				const remaining = paidKobo - returned;
				const amountKobo = input.amountKobo === undefined ? remaining : Math.round(input.amountKobo);
				if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
					return { outcome: "not_refundable", message: remaining <= 0 ? "This order has already been refunded in full." : "The refund amount is not valid." };
				}
				if (amountKobo > remaining) {
					return { outcome: "not_refundable", message: "The refund is more than the money still refundable on this order." };
				}
				const isFull = returned + amountKobo >= paidKobo;
				// A part refund of an order the pharmacy has not received yet would leave a half-paid order to fulfil: only whole refunds then
				if (!isFull && order.merchantSyncStatus !== "synced") {
					return { outcome: "not_refundable", message: "Part of an order can only be refunded after it has reached the pharmacy." };
				}

				const payment = await DrugstorePayment.findOne({ where: { orderId: order.id, purpose: "order", status: "success" }, transaction: t });
				const id = crypto.randomUUID();
				const walletReference = `RF-${id.replace(/-/g, "").slice(0, 20)}`;

				const wallet = await DrugstorePaymentService.lockWallet(order.userId, t);
				const newBalance = wallet.balance + amountKobo;
				await wallet.update({ balance: newBalance }, { transaction: t });
				await DrugstoreWalletTransaction.create(
					{
						walletId: wallet.id,
						type: "credit",
						amount: amountKobo,
						balanceAfter: newBalance,
						reference: walletReference,
						description: `Refund for order ${order.orderCode}: ${REASON_TEXT[input.reason]}`,
						orderId: order.id,
						kind: "order_refund",
					},
					{ transaction: t }
				);

				const refund = await DrugstoreRefund.create(
					{
						id,
						orderId: order.id,
						paymentId: payment?.id || null,
						userId: order.userId,
						amountKobo,
						currency: order.currency || "NGN",
						reasonCode: input.reason,
						reasonNote: input.note || null,
						destination: "wallet",
						status: "completed",
						triggerKey,
						walletReference,
						externalReference: null,
						actorType: input.actorType,
						actorId: input.actorId || null,
						completedAt: new Date(),
						metadata: { originalMethod: order.paymentMethod, originalReference: order.paymentReference, full: isFull },
					},
					{ transaction: t }
				);

				const previousPayment = order.paymentStatus;
				const previousDelivery = order.deliveryStatus;
				const cancelNow = isFull && CANCELLING_REASONS.includes(input.reason) && previousDelivery !== "cancelled";
				await order.update(
					{
						paymentStatus: isFull ? "refunded" : "partially_refunded",
						refundedAmount: (returned + amountKobo) / 100,
						...(cancelNow ? { deliveryStatus: "cancelled" as const, cancelledAt: new Date() } : {}),
					},
					{ transaction: t }
				);

				await DrugstoreOrderStatusHistory.create(
					{
						orderId: order.id,
						statusType: "payment",
						fromStatus: previousPayment,
						toStatus: isFull ? "refunded" : "partially_refunded",
						actorType: input.actorType === "customer" ? "user" : input.actorType === "admin" || input.actorType === "doctor" ? "system" : input.actorType,
						actorId: input.actorId || null,
						note: `Refunded ${(amountKobo / 100).toFixed(2)} to the wallet: ${REASON_TEXT[input.reason]}`,
						metadata: { refundId: refund.id, reason: input.reason },
					},
					{ transaction: t }
				);
				if (cancelNow) {
					await DrugstoreOrderStatusHistory.create(
						{
							orderId: order.id,
							statusType: "delivery",
							fromStatus: previousDelivery,
							toStatus: "cancelled",
							actorType: input.actorType === "customer" ? "user" : input.actorType === "admin" || input.actorType === "doctor" ? "system" : input.actorType,
							actorId: input.actorId || null,
							note: `Order cancelled: ${REASON_TEXT[input.reason]}`,
							metadata: { refundId: refund.id },
						},
						{ transaction: t }
					);
				}

				// A whole refund ends the order: a send to the pharmacy that has not happened yet must never happen
				if (isFull) {
					await DrugstoreSyncEvent.update(
						{ status: "failed", nextRetryAt: null, lastError: "Order was refunded" },
						{ where: { orderId: order.id, status: { [Op.in]: ["pending", "failed", "processing"] } }, transaction: t }
					);
				}

				return { outcome: "refunded", refund };
			});
		} catch (error: any) {
			// Two callers raced on the same cause: the loser reads the winner's refund instead of failing
			if (error?.name === "SequelizeUniqueConstraintError") {
				const winner = await DrugstoreRefund.findOne({ where: { triggerKey } });
				if (winner) return { outcome: "already", refund: winner };
			}
			throw error;
		}
	}
}
