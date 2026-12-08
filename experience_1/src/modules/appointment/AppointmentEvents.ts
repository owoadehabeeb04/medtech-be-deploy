import { Transaction } from "sequelize";
import { MessagingService } from "../messaging/Messaging.service";
import { DoctorNotificationsService } from "../notifications/DoctorNotifications.service";
import { PatientNotificationsService } from "../notifications/PatientNotifications.service";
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
	const event = await AppointmentEvent.create({ appointmentId, type, actorType, actorId, data, notifyTo, notifyAttempts: 0 }, { transaction });
	// The doctor's bell and push are written in the same transaction, so they exist exactly when the event does
	await DoctorNotificationsService.fromAppointmentEvent({ id: event.id, appointmentId, type, actorType, data }, transaction);
	// The patient's bell, in the same transaction, for the events they are emailed about
	await PatientNotificationsService.fromAppointmentEvent({ id: event.id, appointmentId, type, actorType, data, notifyTo }, transaction);
	// A paid booking opens the chat thread; starting and finishing the consultation add its "beginning" and "ended" lines
	await MessagingService.onAppointmentEvent({ id: event.id, appointmentId, type }, transaction);
};
