import { QueryTypes, Transaction } from "sequelize";
import { Appointment } from "./Appointment.model";
import { priceFor } from "./AppointmentPolicy";
import { recordAppointmentEvent } from "./AppointmentEvents";
import { AppointmentPaymentService } from "./AppointmentPayment.service";
import { MessageAlerts } from "../messaging/MessageAlerts";

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

// How long a patient gets to pay after the fee changed (the normal hold is short)
const holdMinutes = () => Number(process.env.PRICE_CHANGE_HOLD_MINUTES) || 60;

export interface Repriced {
	appointmentId: number;
	patientId: number;
	bookingCode: string | null;
	previousTotalKobo: number;
	newTotalKobo: number;
	holdUntil: Date;
}

/**
 * The doctor changed their fee. Bookings that are still waiting for payment move to the new price (the patient has not paid, so the doctor
 * must not be paid the old amount), the hold is lengthened so the patient has time to top up, any half-started card or transfer payment for the old
 * amount is closed, and the patient is told through the appointment's history (which sends the email). Paid bookings are never touched: the
 * price a patient paid is the price agreed. Runs inside the transaction that saves the new fee.
 */
export const repriceUnpaidBookings = async (doctorId: number, newRateKobo: number, t: Transaction): Promise<Repriced[]> => {
	const pricing = priceFor(newRateKobo);
	const rows = (await Appointment.sequelize!.query(
		`SELECT id FROM appointments WHERE medic_id = :doctorId AND status = 'awaiting_payment' AND hold_expires_at > now() AND total_kobo IS DISTINCT FROM :total ORDER BY id FOR UPDATE`,
		{ replacements: { doctorId, total: pricing.totalKobo }, type: QueryTypes.SELECT, transaction: t }
	)) as Array<{ id: number }>;

	const changed: Repriced[] = [];
	for (const { id } of rows) {
		const appointment = await Appointment.findByPk(id, { transaction: t, lock: true });
		// Decided again under the lock: it may have just been paid or have run out
		if (!appointment || appointment.status !== "awaiting_payment" || !appointment.holdExpiresAt || appointment.holdExpiresAt <= new Date() || appointment.totalKobo === pricing.totalKobo) continue;
		const previousTotalKobo = appointment.totalKobo || 0;
		const holdUntil = new Date(Math.max(appointment.holdExpiresAt.getTime(), Date.now() + holdMinutes() * 60_000));
		await appointment.update(
			{ rateKobo: pricing.rateKobo, serviceChargeKobo: pricing.serviceChargeKobo, totalKobo: pricing.totalKobo, previousTotalKobo, priceChangedAt: new Date(), holdExpiresAt: holdUntil },
			{ transaction: t }
		);
		await AppointmentPaymentService.closeOpenPayments(appointment.id, t);
		await recordAppointmentEvent(
			appointment.id,
			"price_changed",
			"doctor",
			doctorId,
			{ previousTotalKobo, newTotalKobo: pricing.totalKobo, direction: pricing.totalKobo > previousTotalKobo ? "up" : "down", holdUntil: holdUntil.toISOString() },
			"patient",
			t
		);
		changed.push({ appointmentId: appointment.id, patientId: appointment.appointmentBookedBy, bookingCode: appointment.bookingCode, previousTotalKobo, newTotalKobo: pricing.totalKobo, holdUntil });
	}
	return changed;
};

/** After the fee change is saved: a push to each patient's phone (best effort; the email is sent from the appointment history). */
export const pushPriceChanges = async (changes: Repriced[]): Promise<void> => {
	await Promise.all(
		changes.map(async (change) => {
			const up = change.newTotalKobo > change.previousTotalKobo;
			try {
				await MessageAlerts.pushToPatient(change.patientId, {
					title: up ? "Consultation fee updated" : "Consultation fee lowered",
					body: up
						? `The fee for your appointment went from ${naira(change.previousTotalKobo)} to ${naira(change.newTotalKobo)}. Top up your wallet to keep your slot.`
						: `Good news: the fee for your appointment dropped from ${naira(change.previousTotalKobo)} to ${naira(change.newTotalKobo)}.`,
					data: { type: "appointment_price_changed", appointmentId: String(change.appointmentId) },
					collapseKey: `appointment-price-${change.appointmentId}`,
				});
			} catch (error) {
				console.error(`[Repricing] push for appointment ${change.appointmentId}: ${(error as Error).message}`);
			}
		})
	);
};
