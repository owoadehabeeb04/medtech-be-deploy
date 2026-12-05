import crypto from "crypto";
import { Transaction } from "sequelize";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";
import { DrugstorePaymentService } from "../payments/DrugstorePayment.service";
import { DrugstoreRefund, RefundActor, RefundReason } from "../payments/DrugstoreRefund.model";
import { Appointment } from "./Appointment.model";

const REASON_TEXT: Partial<Record<RefundReason, string>> = {
	appointment_cancelled_by_patient: "you cancelled your appointment",
	appointment_declined: "the consultant could not take your appointment",
	appointment_cancelled_by_doctor: "the consultant cancelled your appointment",
	appointment_not_answered: "the consultant did not respond in time",
	appointment_slot_unavailable: "the time you paid for was no longer available",
};

export type AppointmentRefundOutcome = { outcome: "refunded"; refund: DrugstoreRefund } | { outcome: "already"; refund: DrugstoreRefund } | { outcome: "nothing" };

/**
 * THE way money goes back for a consultation: always to the wallet, always inside the caller's transaction (which already holds the
 * appointment row, and takes the wallet row here: the same lock order as everywhere else). The unique trigger key (one refund per
 * appointment per cause) and the unique wallet reference make a second refund impossible even if this were called twice at once.
 */
export class AppointmentRefundService {
	static async refundInTransaction(
		appointment: Appointment,
		amountKobo: number,
		reason: RefundReason,
		actorType: RefundActor,
		actorId: number | null,
		note: string | null,
		t: Transaction
	): Promise<AppointmentRefundOutcome> {
		if (!Number.isInteger(amountKobo) || amountKobo <= 0) return { outcome: "nothing" };

		const triggerKey = `appointment:${appointment.id}:${reason}`;
		const repeated = await DrugstoreRefund.findOne({ where: { triggerKey }, transaction: t });
		if (repeated) return { outcome: "already", refund: repeated };

		const paid = appointment.paidKobo || 0;
		const returned = appointment.refundedKobo || 0;
		if (amountKobo > paid - returned) throw new Error(`Refund of ${amountKobo} is more than the ${paid - returned} still refundable on appointment ${appointment.id}`);

		const id = crypto.randomUUID();
		const walletReference = `RF-${id.replace(/-/g, "").slice(0, 20)}`;
		const wallet = await DrugstorePaymentService.lockWallet(appointment.appointmentBookedBy, t);
		const newBalance = wallet.balance + amountKobo;
		await wallet.update({ balance: newBalance }, { transaction: t });
		await DrugstoreWalletTransaction.create(
			{
				walletId: wallet.id,
				type: "credit",
				amount: amountKobo,
				balanceAfter: newBalance,
				reference: walletReference,
				description: `Refund for appointment ${appointment.bookingCode || appointment.id}: ${REASON_TEXT[reason] || "refund"}`,
				orderId: null,
				appointmentId: appointment.id,
				kind: "consultation_refund",
			},
			{ transaction: t }
		);
		const refund = await DrugstoreRefund.create(
			{
				id,
				orderId: null,
				appointmentId: appointment.id,
				paymentId: appointment.paymentId,
				userId: appointment.appointmentBookedBy,
				amountKobo,
				currency: "NGN",
				reasonCode: reason,
				reasonNote: note,
				destination: "wallet",
				status: "completed",
				triggerKey,
				walletReference,
				externalReference: null,
				actorType,
				actorId: actorId === null ? null : String(actorId),
				completedAt: new Date(),
				metadata: { bookingCode: appointment.bookingCode, paidKobo: paid },
			},
			{ transaction: t }
		);
		await appointment.update({ refundedKobo: returned + amountKobo }, { transaction: t });
		return { outcome: "refunded", refund };
	}
}
