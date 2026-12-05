import { Transaction } from "sequelize";
import { AppointmentActor, AppointmentEvent } from "./AppointmentEvent.model";

/**
 * Write one line of an appointment's history. Always called inside the transaction that makes the change, so the history can never
 * disagree with the appointment. notifyTo makes the row an email to send (the notifier job sends it and stamps notified_at).
 */
export const recordAppointmentEvent = async (
	appointmentId: number,
	type: string,
	actorType: AppointmentActor,
	actorId: number | null,
	data: Record<string, any> | null,
	notifyTo: "doctor" | "patient" | "both" | null,
	transaction: Transaction
): Promise<void> => {
	await AppointmentEvent.create({ appointmentId, type, actorType, actorId, data, notifyTo, notifyAttempts: 0 }, { transaction });
};
