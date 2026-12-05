import crypto from "crypto";
import { applicationConfig } from "../../config";

/**
 * Every rule about money, time and who may do what to an appointment lives here as plain functions of their inputs (no database,
 * no clock unless passed in), so the rules can be read in one place and tested without a server.
 */

const cfg = () => applicationConfig.appointments!;

// ---------------------------------------------------------------------------------------------------------------- price

export interface Pricing {
	rateKobo: number;
	serviceChargeKobo: number;
	totalKobo: number;
}

/** The patient pays the doctor's rate plus the service charge; the doctor earns the whole rate. Whole kobo, rounded half up. */
export const priceFor = (rateKobo: number, bps: number = cfg().serviceChargeBps): Pricing => {
	const serviceChargeKobo = Math.floor((rateKobo * bps + 5000) / 10000);
	return { rateKobo, serviceChargeKobo, totalKobo: rateKobo + serviceChargeKobo };
};

// ---------------------------------------------------------------------------------------------------------------- booking code

// No 0/O/1/I/L: a code is read out over the phone
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const newBookingCode = (): string => {
	const bytes = crypto.randomBytes(6);
	let code = "";
	for (let index = 0; index < 6; index += 1) code += CODE_ALPHABET[bytes[index] % CODE_ALPHABET.length];
	return code;
};

// ---------------------------------------------------------------------------------------------------------------- text limits

export const countWords = (text: string): number => (text.trim() ? text.trim().split(/\s+/).length : 0);

// ---------------------------------------------------------------------------------------------------------------- deadlines

const hours = (count: number) => count * 3600_000;
const minutes = (count: number) => count * 60_000;

/** The doctor must answer by this instant: 12 hours after payment, but never later than 2 hours before the slot. */
export const doctorResponseDeadline = (paidAt: Date, startsAt: Date): Date => {
	const byDuration = paidAt.getTime() + hours(cfg().doctorResponseHours);
	const bySlot = startsAt.getTime() - minutes(cfg().doctorResponseCutoffMinutes);
	return new Date(Math.min(byDuration, bySlot));
};

// ---------------------------------------------------------------------------------------------------------------- cancel / refund

export type CancelActor = "patient" | "doctor" | "system";

export interface RefundDecision {
	/** kobo that go back to the wallet (0 = nothing) */
	refundKobo: number;
	/** why, in words the app can show */
	basis: "unpaid" | "not_yet_accepted" | "full_notice" | "late_notice" | "too_late" | "doctor_or_system";
	message: string;
}

export interface MoneyFacts {
	status: string;
	startsAt: Date;
	paidKobo: number;
	refundedKobo: number;
	serviceChargeKobo: number;
}

/**
 * How much of a PAID appointment goes back when it is cancelled.
 *  - the doctor (or the system: no answer, slot lost) cancels: everything
 *  - the patient cancels before the doctor has accepted: everything (the doctor has not committed yet)
 *  - the patient cancels 24 hours or more ahead: everything
 *  - 2 to 24 hours ahead: the consultation fee, the service charge is kept
 *  - under 2 hours or after the start: nothing
 * Whatever has already been refunded is never refunded twice.
 */
export const decideRefund = (facts: MoneyFacts, actor: CancelActor, now: Date): RefundDecision => {
	const remaining = Math.max(facts.paidKobo - facts.refundedKobo, 0);
	if (facts.paidKobo <= 0) return { refundKobo: 0, basis: "unpaid", message: "Nothing was paid, so there is nothing to refund." };
	if (remaining === 0) return { refundKobo: 0, basis: "doctor_or_system", message: "This appointment was already refunded." };
	if (actor !== "patient") return { refundKobo: remaining, basis: "doctor_or_system", message: "You will get a full refund to your wallet." };
	if (facts.status === "pending") return { refundKobo: remaining, basis: "not_yet_accepted", message: "The consultant has not accepted yet, so you will get a full refund to your wallet." };

	const leadMs = facts.startsAt.getTime() - now.getTime();
	if (leadMs >= hours(cfg().patientFullRefundHours)) return { refundKobo: remaining, basis: "full_notice", message: "You will get a full refund to your wallet." };
	if (leadMs >= hours(cfg().patientPartialRefundHours)) {
		const refundKobo = Math.max(remaining - facts.serviceChargeKobo, 0);
		return { refundKobo, basis: "late_notice", message: "Cancelling less than 24 hours ahead: the consultation fee is refunded to your wallet, the service charge is not." };
	}
	return { refundKobo: 0, basis: "too_late", message: "Cancelling less than 2 hours ahead is not refundable." };
};

// ---------------------------------------------------------------------------------------------------------------- what the app may offer

export interface ActionFacts extends MoneyFacts {
	rescheduleCount: number;
	reviewed: boolean;
	endsAt: Date | null;
}

export interface Actions {
	canPay: boolean;
	canCancel: boolean;
	canReschedule: boolean;
	canReview: boolean;
	canRebook: boolean;
	/** when an action is unavailable, a plain reason the app can show */
	reason?: string;
}

/** What the patient's screen may offer for one appointment, computed here so the app never repeats the rules. */
export const patientActions = (facts: ActionFacts, now: Date): Actions => {
	const lead = facts.startsAt.getTime() - now.getTime();
	const status = facts.status;
	const active = status === "pending" || status === "confirmed";
	const canCancel = status === "awaiting_payment" || (active && lead > 0);
	const canReschedule = active && lead >= hours(cfg().patientRescheduleMinHours) && facts.rescheduleCount < cfg().patientRescheduleMax;
	let reason: string | undefined;
	if (active && !canReschedule) {
		reason = facts.rescheduleCount >= cfg().patientRescheduleMax ? `You can reschedule an appointment ${cfg().patientRescheduleMax} times.` : `You can reschedule up to ${cfg().patientRescheduleMinHours} hours before the appointment.`;
	}
	return {
		canPay: status === "awaiting_payment",
		canCancel,
		canReschedule,
		canReview: status === "completed" && !facts.reviewed,
		canRebook: status === "completed" || status === "cancelled" || status === "declined" || status === "expired",
		reason,
	};
};

export const holdUntil = (now: Date, extraMinutes = 0): Date => new Date(now.getTime() + minutes(Math.max(cfg().holdMinutes, extraMinutes)));
