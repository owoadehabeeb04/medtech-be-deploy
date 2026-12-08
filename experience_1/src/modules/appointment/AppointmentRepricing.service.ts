import { QueryTypes, Transaction } from "sequelize";
import { Appointment } from "./Appointment.model";
import { priceFor } from "./AppointmentPolicy";
import { recordAppointmentEvent } from "./AppointmentEvents";
import { AppointmentPaymentService } from "./AppointmentPayment.service";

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
