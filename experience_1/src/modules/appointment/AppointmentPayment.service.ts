import { QueryTypes, Transaction } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";
import { DrugstorePayment } from "../payments/DrugstorePayment.model";
import { DrugstorePaymentService, PAGA_PROVIDER, PaymentUnavailableError, SettleResult, UNAVAILABLE_MESSAGE, referenceFor } from "../payments/DrugstorePayment.service";
import { User } from "../users/User.model";
import { Appointment } from "./Appointment.model";
import { recordAppointmentEvent } from "./AppointmentEvents";

const db = () => Appointment.sequelize!;
const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });
const pgCode = (error: any): string | undefined => error?.parent?.code || error?.original?.code || error?.code;

/** Name the doctor for wallet lines and emails */
const doctorName = async (doctorId: number | null, t?: Transaction): Promise<string> => {
	if (!doctorId) return "your consultant";
	const [row] = (await db().query(`SELECT display_name FROM doctor_directory WHERE doctor_id = :doctorId`, { replacements: { doctorId }, type: QueryTypes.SELECT, transaction: t })) as any[];
	return row?.display_name || "your consultant";
};

/** Money rules for paying a booking: wallet (instant), card or bank transfer (Paga Checkout). */
export class AppointmentPaymentService {
	/** Why a booking cannot be paid right now, or null when it can (an expired hold is revived by the caller if the time is still free). */
	private static unpayable(appointment: Appointment): ApiResponse | null {
		switch (appointment.status) {
			case "awaiting_payment":
			case "expired":
				return null;
			case "pending":
			case "confirmed":
			case "checked_in":
			case "in_progress":
			case "completed":
				return fail(409, "This appointment is already paid.", { code: "ALREADY_PAID" });
			default:
				return fail(409, "This appointment was cancelled, so it cannot be paid. Please book again.", { code: "NOT_PAYABLE" });
		}
	}

	/**
	 * An unpaid booking whose hold ran out (and was marked expired) can be paid if nobody has taken the time. Moving it back to
	 * awaiting_payment is the check: the database refuses it if the time is now taken by someone else.
	 */
	private static async revive(appointment: Appointment, extraMinutes: number, t: Transaction): Promise<ApiResponse | null> {
		const now = new Date();
		const until = new Date(now.getTime() + Math.max(applicationConfig.appointments!.holdMinutes, extraMinutes) * 60_000);
		if (appointment.status === "expired") {
			try {
				await db().transaction({ transaction: t }, async (savepoint) => {
					await appointment.update({ status: "awaiting_payment", holdExpiresAt: until }, { transaction: savepoint });
				});
			} catch (error: any) {
				if (pgCode(error) === "23P01" || pgCode(error) === "23505") return fail(409, "Sorry, that time was taken while you were paying. Please choose another time.", { code: "SLOT_TAKEN" });
				throw error;
			}
		} else if (!appointment.holdExpiresAt || appointment.holdExpiresAt < until) {
			await appointment.update({ holdExpiresAt: until }, { transaction: t });
		}
		return null;
	}

	// ------------------------------------------------------------------------------------------------------ wallet

	static async payWithWallet(userId: number, appointmentId: number): Promise<ApiResponse> {
		return db().transaction(async (t): Promise<ApiResponse> => {
			const appointment = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId }, transaction: t, lock: true });
			if (!appointment) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			const blocked = this.unpayable(appointment);
			if (blocked) return blocked;
			if (!appointment.totalKobo || appointment.totalKobo <= 0) return fail(409, "This appointment has no price to pay.", { code: "NOT_PAYABLE" });

			const revived = await this.revive(appointment, 0, t);
			if (revived) return revived;

			// Lock order: payment (none yet) -> appointment (held) -> wallet
			const wallet = await DrugstorePaymentService.lockWallet(userId, t);
			if (wallet.balance < appointment.totalKobo) {
				const shortfallKobo = appointment.totalKobo - wallet.balance;
				const money = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
				const raised = appointment.priceChangedAt && appointment.previousTotalKobo !== null && appointment.totalKobo > appointment.previousTotalKobo;
				const message = raised
					? `The consultation fee went up from ${money(appointment.previousTotalKobo!)} to ${money(appointment.totalKobo)}. Your wallet has ${money(wallet.balance)}, so please top up at least ${money(shortfallKobo)} to pay.`
					: `Your wallet has ${money(wallet.balance)} but this appointment costs ${money(appointment.totalKobo)}. Please top up at least ${money(shortfallKobo)}, or pay by card or transfer.`;
				return fail(402, message, { code: "INSUFFICIENT_BALANCE", balanceKobo: wallet.balance, requiredKobo: appointment.totalKobo, shortfallKobo, priceChanged: Boolean(raised), previousTotalKobo: appointment.previousTotalKobo });
			}

			const reference = referenceFor("appointment");
			const consultant = await doctorName(appointment.medicId, t);
			const payment = await DrugstorePayment.create(
				{
					reference,
					purpose: "appointment",
					userId,
					orderId: null,
					provider: "wallet",
					amountKobo: appointment.totalKobo,
					status: "success",
					appliedAs: "appointment_paid",
					late: false,
					expiresAt: new Date(),
					settledAt: new Date(),
					paidAmountKobo: appointment.totalKobo,
					settledBy: "wallet",
					metadata: { type: "appointment", appointmentId: appointment.id, paymentMethod: "wallet" },
				},
				{ transaction: t }
			);
			const newBalance = wallet.balance - appointment.totalKobo;
			await wallet.update({ balance: newBalance }, { transaction: t });
			await DrugstoreWalletTransaction.create(
				{
					walletId: wallet.id,
					type: "debit",
					amount: appointment.totalKobo,
					balanceAfter: newBalance,
					reference,
					description: `Consultation fee: ${consultant} (${appointment.bookingCode})`,
					orderId: null,
					appointmentId: appointment.id,
					kind: "consultation_fee",
				},
				{ transaction: t }
			);

			await this.markPaid(appointment, payment, "wallet", t);
			return {
				status: true,
				code: 200,
				message: "Payment successful",
				data: { appointmentId: appointment.id, bookingCode: appointment.bookingCode, status: appointment.status, paidKobo: appointment.paidKobo, method: "wallet", walletBalanceKobo: newBalance },
			};
		});
	}

	/** The appointment becomes a paid request waiting for the doctor. Called inside the transaction that holds the appointment row. */
	private static async markPaid(appointment: Appointment, payment: DrugstorePayment, method: string, t: Transaction): Promise<void> {
		await appointment.update({ status: "pending", paidAt: new Date(), paidKobo: payment.amountKobo, paymentId: payment.id, holdExpiresAt: null }, { transaction: t });
		await recordAppointmentEvent(appointment.id, "paid", "patient", appointment.appointmentBookedBy, { method, amountKobo: payment.amountKobo, reference: payment.reference }, "both", t);
	}

	// ------------------------------------------------------------------------------------------------------ card / transfer

	static async startExternalPayment(userId: number, appointmentId: number, method: "card" | "bank_transfer"): Promise<ApiResponse> {
		try {
			DrugstorePaymentService.assertConfigured();
		} catch (error) {
			if (error instanceof PaymentUnavailableError) return fail(503, UNAVAILABLE_MESSAGE);
			throw error;
		}
		const user = await User.findByPk(userId);
		if (!user?.email) return fail(400, "Add an email address to your account before paying by card or transfer.", { code: "EMAIL_REQUIRED" });

		const outcome = await db().transaction(async (t): Promise<ApiResponse | DrugstorePayment> => {
			await this.lockOpenPayments(appointmentId, t);
			const appointment = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId }, transaction: t, lock: true });
			if (!appointment) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
			const blocked = this.unpayable(appointment);
			if (blocked) return blocked;
			if (!appointment.totalKobo || appointment.totalKobo <= 0) return fail(409, "This appointment has no price to pay.", { code: "NOT_PAYABLE" });

			// Hold the time for as long as Paga allows the payment to be made, plus a little
			const expiryMinutes = applicationConfig.payments!.pendingExpiryMinutes + 2;
			const revived = await this.revive(appointment, expiryMinutes, t);
			if (revived) return revived;

			// Same method asked again while a payment is still open: give back the same payment (and so the same Paga reference)
			const [open] = (await db().query(
				`SELECT id FROM drugstore_payments
				  WHERE purpose = 'appointment' AND status = 'pending' AND (metadata->>'appointmentId') = :appointmentId
				    AND metadata->>'paymentMethod' = :method AND expires_at > now()
				  ORDER BY created_at DESC LIMIT 1`,
				{ replacements: { appointmentId: String(appointment.id), method }, type: QueryTypes.SELECT, transaction: t }
			)) as any[];
			if (open) {
				const existing = await DrugstorePayment.findByPk(open.id, { transaction: t });
				if (existing) return existing;
			}

			// Any other open attempt is closed first, so only one payment can book this appointment
			await this.closeOpenPayments(appointment.id, t);
			return DrugstorePayment.create(
				{
					reference: referenceFor("appointment"),
					purpose: "appointment",
					userId,
					orderId: null,
					provider: PAGA_PROVIDER,
					amountKobo: appointment.totalKobo,
					status: "pending",
					late: false,
					expiresAt: new Date(Date.now() + applicationConfig.payments!.pendingExpiryMinutes * 60_000),
					metadata: { type: "appointment", appointmentId: appointment.id, paymentMethod: method },
				},
				{ transaction: t }
			);
		});
		if (!(outcome instanceof DrugstorePayment)) return outcome;

		const authorizationUrl = DrugstorePaymentService.orderCheckoutLink(outcome, user.email, method);
		return {
			status: true,
			code: 200,
			message: "Payment started",
			data: { appointmentId, reference: outcome.reference, authorizationUrl, amountKobo: outcome.amountKobo, provider: PAGA_PROVIDER, method, expiresAt: outcome.expiresAt.toISOString() },
		};
	}

	/** The app calls this when the patient comes back from the payment page. Paga is asked; nothing is trusted from the app. */
	static async confirm(userId: number, appointmentId: number): Promise<ApiResponse> {
		const appointment = await Appointment.findOne({ where: { id: appointmentId, appointmentBookedBy: userId } });
		if (!appointment) return fail(404, "We could not find that appointment. It may have been removed, or it belongs to another account.", { code: "APPOINTMENT_NOT_FOUND" });
		if (appointment.paymentId) return { status: true, code: 200, message: "Payment confirmed", data: { paid: true, status: appointment.status } };

		// A patient who switched from card to transfer may have paid the FIRST one: look at every recent open or closed attempt, newest first
		const attempts = (await db().query(
			`SELECT id FROM drugstore_payments WHERE purpose = 'appointment' AND (metadata->>'appointmentId') = :appointmentId AND status IN ('pending','expired','cancelled') AND provider = 'paga'
			  ORDER BY created_at DESC LIMIT 5`,
			{ replacements: { appointmentId: String(appointment.id) }, type: QueryTypes.SELECT }
		)) as Array<{ id: string }>;
		if (!attempts.length) return { status: true, code: 200, message: "No payment is waiting for this appointment", data: { paid: false, status: appointment.status } };

		let paidPayment: DrugstorePayment | null = null;
		let paidKobo = 0;
		for (const attempt of attempts) {
			const payment = await DrugstorePayment.findByPk(attempt.id);
			if (!payment) continue;
			let check;
			try {
				check = await DrugstorePaymentService.check(payment);
			} catch (error) {
				if (error instanceof PaymentUnavailableError) return fail(503, UNAVAILABLE_MESSAGE);
				throw error;
			}
			if (check.state === "mismatch") return fail(409, "The amount paid does not match this appointment. Support has been told and will contact you.", { code: "AMOUNT_MISMATCH" });
			if (check.state === "paid") {
				paidPayment = payment;
				paidKobo = check.paidKobo;
				break;
			}
		}
		if (!paidPayment) return { status: true, code: 200, message: "Your payment has not been confirmed yet. If you have paid, wait a moment and try again.", data: { paid: false, status: appointment.status } };

		const result = await DrugstorePaymentService.settle(paidPayment.reference, { source: "confirm", paidKobo });
		const fresh = await Appointment.findByPk(appointmentId);
		if (result.outcome === "credited") {
			return { status: true, code: 200, message: "The time you chose was no longer available, so your payment was returned to your wallet.", data: { paid: false, returnedToWallet: true, status: fresh?.status } };
		}
		return { status: true, code: 200, message: "Payment confirmed", data: { paid: true, status: fresh?.status } };
	}

	// ------------------------------------------------------------------------------------------------------ called by settle()

	/** Inside settle()'s transaction, with the payment row locked. Books the appointment, or returns the money to the wallet. */
	static async applyExternalPayment(payment: DrugstorePayment, options: { source: "confirm" | "webhook" | "sweeper"; paidKobo: number }, late: boolean, t: Transaction): Promise<SettleResult> {
		const appointmentId = Number((payment.metadata as any)?.appointmentId);
		const appointment = Number.isInteger(appointmentId) ? await Appointment.findOne({ where: { id: appointmentId }, transaction: t, lock: true }) : null;

		const toWallet = async (eventType: string): Promise<SettleResult> => {
			const result = await DrugstorePaymentService.creditWallet(payment, options, true, t);
			if (appointment) await recordAppointmentEvent(appointment.id, eventType, "system", null, { reference: payment.reference, amountKobo: payment.amountKobo }, "patient", t);
			return result;
		};

		if (!appointment) return toWallet("payment_returned_to_wallet");
		if (appointment.paymentId === payment.id) {
			await payment.update({ status: "success", appliedAs: "appointment_paid", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source }, { transaction: t });
			return { outcome: "already", payment };
		}
		if (appointment.status !== "awaiting_payment" && appointment.status !== "expired") return toWallet("payment_returned_to_wallet");

		// An expired hold may have been taken by someone else: reviving it is the test (the database refuses if so)
		if (appointment.status === "expired") {
			try {
				await db().transaction({ transaction: t }, async (savepoint) => {
					await appointment.update({ status: "awaiting_payment" }, { transaction: savepoint });
				});
			} catch (error: any) {
				if (pgCode(error) === "23P01" || pgCode(error) === "23505") return toWallet("payment_returned_to_wallet");
				throw error;
			}
		}

		await payment.update({ status: "success", appliedAs: "appointment_paid", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source }, { transaction: t });
		await this.markPaid(appointment, payment, "paga", t);
		return { outcome: "appointment_paid", payment, appointmentId: appointment.id, late };
	}

	/**
	 * settle() takes locks in the order payment -> appointment -> wallet. Anything that closes a payment while holding the appointment would
	 * take them the other way round and could deadlock with a payment arriving at that moment, so such code locks the open payments FIRST.
	 */
	static async lockOpenPayments(appointmentId: number, t: Transaction): Promise<void> {
		await db().query(
			`SELECT id FROM drugstore_payments WHERE purpose = 'appointment' AND status = 'pending' AND (metadata->>'appointmentId') = :appointmentId ORDER BY id FOR UPDATE`,
			{ replacements: { appointmentId: String(appointmentId) }, transaction: t }
		);
	}

	/** Used when an unpaid booking is cancelled or its hold ends: a payment still open for it must not book it later. */
	static async closeOpenPayments(appointmentId: number, t: Transaction): Promise<void> {
		await db().query(
			`UPDATE drugstore_payments SET status = 'cancelled', updated_at = now()
			  WHERE purpose = 'appointment' AND status = 'pending' AND (metadata->>'appointmentId') = :appointmentId`,
			{ replacements: { appointmentId: String(appointmentId) }, transaction: t }
		);
	}
}
