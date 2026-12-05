import { QueryTypes } from "sequelize";
import { applicationConfig } from "../../config";
import { Appointment } from "./Appointment.model";
import { AppointmentDoctorService } from "./AppointmentDoctor.service";

/**
 * Release holds whose time ran out. Availability and booking already ignore an expired hold, so this only tidies the status (and keeps the
 * unpaid bookings out of "upcoming"). Safe to run on any number of servers at once: one statement decides.
 */
export const expireStaleHolds = async (): Promise<number> => {
	const rows = (await Appointment.sequelize!.query(
		`UPDATE appointments SET status = 'expired', updated_at = now() WHERE status = 'awaiting_payment' AND hold_expires_at <= now() RETURNING id`,
		{ type: QueryTypes.SELECT }
	)) as any[];
	return rows.length;
};

/** Decline (and refund) paid requests the consultant did not answer in time. Each one is decided again under its own lock. */
export const declineUnansweredRequests = async (): Promise<{ checked: number; declined: number; errors: number }> => {
	const { doctorResponseHours, doctorResponseCutoffMinutes } = applicationConfig.appointments!;
	const due = (await Appointment.sequelize!.query(
		`SELECT id FROM appointments
		  WHERE status = 'pending' AND paid_at IS NOT NULL
		    AND LEAST(paid_at + make_interval(hours => :hours), schedule_date - make_interval(mins => :cutoff)) <= now()
		  ORDER BY schedule_date ASC LIMIT 50`,
		{ replacements: { hours: doctorResponseHours, cutoff: doctorResponseCutoffMinutes }, type: QueryTypes.SELECT }
	)) as Array<{ id: number }>;

	const summary = { checked: due.length, declined: 0, errors: 0 };
	for (const row of due) {
		try {
			if (await AppointmentDoctorService.autoDecline(row.id)) summary.declined += 1;
		} catch (error) {
			summary.errors += 1;
			console.error(`[Appointments] auto-decline of ${row.id} failed:`, (error as Error).message);
		}
	}
	return summary;
};
