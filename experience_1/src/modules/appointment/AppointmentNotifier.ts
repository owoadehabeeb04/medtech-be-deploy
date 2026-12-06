import { QueryTypes } from "sequelize";
import SendEmail from "../../utils/SendEmail";
import { AppointmentEvent } from "./AppointmentEvent.model";
import { DEFAULT_TIMEZONE, toLocal } from "./appointment-time";
import { doctorResponseDeadline } from "./AppointmentPolicy";

const MAX_ATTEMPTS = 5;
const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const when = (instant: Date | string) => toLocal(new Date(instant), DEFAULT_TIMEZONE).toFormat("cccc d LLLL yyyy, h:mm a");

export interface EmailParty {
	email: string | null;
	name: string;
}

export interface AppointmentFacts {
	id: number;
	bookingCode: string | null;
	status: string;
	startsAt: Date;
	paidAt: Date | null;
	patientName: string;
	consultationType: string;
	totalKobo: number;
}

export interface Composed {
	to: "doctor" | "patient";
	subject: string;
	title: string;
	intro: string;
	rows: Array<{ label: string; value: string }>;
	footnote?: string;
}

/**
 * What each event says to whom. Pure: the same inputs always give the same emails, so the wording can be tested without sending anything.
 * An event that says nothing to someone returns nothing for them.
 */
export const composeAppointmentEmails = (
	event: { type: string; actorType: string; data: Record<string, any> | null; notifyTo: string | null },
	appointment: AppointmentFacts,
	doctor: EmailParty,
	patient: EmailParty
): Composed[] => {
	const code = appointment.bookingCode || `#${appointment.id}`;
	const data = event.data || {};
	const details = [
		{ label: "Booking ID", value: code },
		{ label: "Patient", value: appointment.patientName },
		{ label: "Consultation", value: appointment.consultationType },
		{ label: "Date and time", value: when(appointment.startsAt) },
	];
	const out: Composed[] = [];
	const wantsDoctor = event.notifyTo === "doctor" || event.notifyTo === "both";
	const wantsPatient = event.notifyTo === "patient" || event.notifyTo === "both";

	switch (event.type) {
		case "paid": {
			if (wantsDoctor) {
				const respondBy = appointment.paidAt ? doctorResponseDeadline(appointment.paidAt, appointment.startsAt) : null;
				out.push({
					to: "doctor",
					subject: `New appointment request ${code}`,
					title: "You have a new appointment request",
					intro: `${appointment.patientName} has booked and paid for an appointment with you. Please accept or decline it in the QuickMedic app${respondBy ? ` before ${when(respondBy)}` : ""}.`,
					rows: details,
					footnote: "If you do not answer in time, the request is declined automatically and the patient is refunded.",
				});
			}
			if (wantsPatient) {
				out.push({
					to: "patient",
					subject: `Payment received for booking ${code}`,
					title: "Your payment was received",
					intro: `Your appointment with ${doctor.name} is booked and waiting for the consultant to confirm. You will get another message as soon as they do.`,
					rows: [...details, { label: "Amount paid", value: naira(Number(data.amountKobo || appointment.totalKobo)) }],
				});
			}
			break;
		}
		case "accepted":
			if (wantsPatient) out.push({ to: "patient", subject: `Appointment confirmed ${code}`, title: "Your appointment is confirmed", intro: `${doctor.name} has accepted your appointment.`, rows: details });
			break;
		case "declined":
			if (wantsPatient) {
				out.push({
					to: "patient",
					subject: `Appointment declined ${code}`,
					title: "Your appointment could not be taken",
					intro: `${doctor.name} could not take this appointment${data.reason ? `: ${data.reason}` : ""}. ${data.refundKobo ? `${naira(Number(data.refundKobo))} has been returned to your wallet.` : ""}`.trim(),
					rows: details,
				});
			}
			break;
		case "auto_declined":
			if (wantsPatient) out.push({ to: "patient", subject: `Appointment not answered ${code}`, title: "Your appointment was not answered in time", intro: `${doctor.name} did not respond in time, so the appointment was cancelled. ${data.refundKobo ? `${naira(Number(data.refundKobo))} has been returned to your wallet.` : ""}`.trim(), rows: details });
			if (wantsDoctor) out.push({ to: "doctor", subject: `Appointment request expired ${code}`, title: "An appointment request expired", intro: `You did not answer the request from ${appointment.patientName} in time, so it was declined and the patient was refunded.`, rows: details });
			break;
		case "cancelled":
			if (event.actorType === "patient" && wantsDoctor) {
				out.push({ to: "doctor", subject: `Appointment cancelled ${code}`, title: "An appointment was cancelled", intro: `${appointment.patientName} cancelled this appointment.`, rows: details });
			}
			if (event.actorType === "patient" && wantsPatient) {
				out.push({
					to: "patient",
					subject: `Appointment cancelled ${code}`,
					title: "Your appointment was cancelled",
					intro: Number(data.refundKobo) > 0 ? `${naira(Number(data.refundKobo))} has been returned to your wallet.` : "No refund applies to this cancellation.",
					rows: details,
				});
			}
			if (event.actorType === "doctor" && wantsPatient) {
				out.push({ to: "patient", subject: `Appointment cancelled ${code}`, title: "Your consultant cancelled the appointment", intro: `${doctor.name} cancelled this appointment${data.reason ? `: ${data.reason}` : ""}. ${Number(data.refundKobo) > 0 ? `${naira(Number(data.refundKobo))} has been returned to your wallet.` : ""}`.trim(), rows: details });
			}
			break;
		case "rescheduled": {
			const change = [...details, { label: "Previously", value: data.from ? when(data.from) : "" }].filter((row) => row.value);
			if (event.actorType === "patient" && wantsDoctor) out.push({ to: "doctor", subject: `Appointment rescheduled ${code}`, title: "An appointment was moved", intro: `${appointment.patientName} moved this appointment to a new time.`, rows: change });
			if (event.actorType === "patient" && wantsPatient) out.push({ to: "patient", subject: `Appointment rescheduled ${code}`, title: "Your appointment was moved", intro: "Your appointment has a new time.", rows: change });
			if (event.actorType === "doctor" && wantsPatient) {
				out.push({ to: "patient", subject: `Appointment rescheduled ${code}`, title: "Your consultant moved your appointment", intro: `${doctor.name} moved your appointment to a new time. If it does not suit you, you can cancel it in the app for a full refund.`, rows: change });
			}
			break;
		}
		case "price_changed": {
			if (!wantsPatient) break;
			const before = Number(data.previousTotalKobo || 0);
			const now = Number(data.newTotalKobo || 0);
			const until = data.holdUntil ? `Your time is held until ${when(data.holdUntil)}.` : "";
			const rows = [...details, { label: "Previous fee", value: naira(before) }, { label: "New fee", value: naira(now) }];
			if (now > before) {
				out.push({ to: "patient", subject: `The fee for your appointment changed ${code}`, title: "Your consultant updated their fee", intro: `${doctor.name} changed their consultation fee from ${naira(before)} to ${naira(now)}. Top up your wallet by the difference, or pay the new amount by card or transfer, to keep your slot. ${until}`.trim(), rows });
			} else {
				out.push({ to: "patient", subject: `The fee for your appointment dropped ${code}`, title: "Your consultant lowered their fee", intro: `${doctor.name} lowered their consultation fee from ${naira(before)} to ${naira(now)}. You pay the new, lower amount. ${until}`.trim(), rows });
			}
			break;
		}
		case "payment_returned_to_wallet":
			if (wantsPatient) out.push({ to: "patient", subject: `Payment returned to your wallet`, title: "Your payment was returned", intro: `The time you paid for (booking ${code}) was no longer available, so ${naira(Number(data.amountKobo || 0))} was returned to your wallet. You can book another time.`, rows: details });
			break;
		case "started":
			if (wantsPatient) out.push({ to: "patient", subject: `Your consultation has started`, title: "Your consultation has started", intro: `${doctor.name} has started your consultation.`, rows: details });
			break;
		case "completed":
			if (wantsPatient) out.push({ to: "patient", subject: `How was your consultation?`, title: "Your consultation has ended", intro: `Thank you for using QuickMedic. Please take a moment to rate your consultation with ${doctor.name} in the app.`, rows: details });
			break;
		default:
			break;
	}
	return out;
};

/** Send the emails waiting in the appointment history. A failed send is retried on the next run, up to 5 times, and never blocks the others. */
export const sendPendingAppointmentEmails = async (batch = 50): Promise<{ sent: number; failed: number; skipped: number }> => {
	const sequelize = AppointmentEvent.sequelize!;
	const summary = { sent: 0, failed: 0, skipped: 0 };
	const sender = new SendEmail();

	await sequelize.transaction(async (t) => {
		// SKIP LOCKED: two servers running this at once take different rows, never the same email
		const events = await AppointmentEvent.findAll({
			where: sequelize.literal(`notify_to IS NOT NULL AND notified_at IS NULL AND notify_attempts < ${MAX_ATTEMPTS}`) as any,
			order: [["id", "ASC"]],
			limit: batch,
			lock: t.LOCK.UPDATE,
			skipLocked: true,
			transaction: t,
		});

		for (const event of events) {
			try {
				const [row] = (await sequelize.query(
					`SELECT a.id, a.booking_code, a.status, a.schedule_date, a.paid_at, a.patient_name, a.total_kobo, a.consultation_type, a.medic_id, a.appointment_booked_by,
					        coalesce(ct.name, a.consultation_type) AS type_name,
					        du.email AS doctor_email, trim(coalesce(du.first_name,'') || ' ' || coalesce(du.last_name,'')) AS doctor_name,
					        pu.email AS patient_email, trim(coalesce(pu.first_name,'') || ' ' || coalesce(pu.last_name,'')) AS patient_account_name
					   FROM appointments a
					   LEFT JOIN consultation_types ct ON ct.key = a.consultation_type
					   LEFT JOIN users du ON du.id = a.medic_id
					   LEFT JOIN users pu ON pu.id = a.appointment_booked_by
					  WHERE a.id = :id`,
					{ replacements: { id: event.appointmentId }, type: QueryTypes.SELECT, transaction: t }
				)) as any[];
				if (!row) {
					await event.update({ notifiedAt: new Date(), notifyAttempts: event.notifyAttempts + 1 }, { transaction: t });
					summary.skipped += 1;
					continue;
				}

				const messages = composeAppointmentEmails(
					{ type: event.type, actorType: event.actorType, data: event.data, notifyTo: event.notifyTo },
					{ id: row.id, bookingCode: row.booking_code, status: row.status, startsAt: new Date(row.schedule_date), paidAt: row.paid_at ? new Date(row.paid_at) : null, patientName: row.patient_name || row.patient_account_name, consultationType: row.type_name, totalKobo: Number(row.total_kobo || 0) },
					{ email: row.doctor_email, name: row.doctor_name ? `Dr ${row.doctor_name}` : "your consultant" },
					{ email: row.patient_email, name: row.patient_account_name || row.patient_name }
				);

				let sentAll = true;
				for (const message of messages) {
					const recipient = message.to === "doctor" ? { email: row.doctor_email, name: row.doctor_name } : { email: row.patient_email, name: row.patient_account_name || row.patient_name };
					if (!recipient.email) continue;
					// Each email is sent once: a recipient already told (recorded in the event data) is skipped on a retry
					const doneKey = `sent_${message.to}`;
					if (event.data && (event.data as any)[doneKey]) continue;
					try {
						await sender.send(recipient.email, message.subject, "appointment-notice", {
							title: message.title,
							intro: message.intro,
							rows: message.rows,
							footnote: message.footnote,
							recipientName: recipient.name || "there",
							currentYear: new Date().getFullYear().toString(),
						});
						event.data = { ...(event.data || {}), [doneKey]: true };
						event.changed("data", true);
					} catch (error) {
						sentAll = false;
						console.error(`[AppointmentNotifier] event ${event.id} to ${message.to} failed:`, (error as Error).message);
					}
				}

				if (sentAll) {
					await event.update({ notifiedAt: new Date(), notifyAttempts: event.notifyAttempts + 1, data: event.data }, { transaction: t });
					summary.sent += 1;
				} else {
					await event.update({ notifyAttempts: event.notifyAttempts + 1, data: event.data }, { transaction: t });
					summary.failed += 1;
				}
			} catch (error) {
				console.error(`[AppointmentNotifier] event ${event.id}:`, (error as Error).message);
				await event.update({ notifyAttempts: event.notifyAttempts + 1 }, { transaction: t });
				summary.failed += 1;
			}
		}
	});
	return summary;
};

