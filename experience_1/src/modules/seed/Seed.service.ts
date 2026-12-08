import { Op, QueryTypes } from "sequelize";
import { DateTime } from "luxon";
import crypto from "crypto";
import { User } from "../users/User.model";
import { UserAuthService } from "../user_auth/UserAuth.service";
import { UserAuth } from "../user_auth/UserAuth.model";
import { AvailabilityService } from "../availability/Availability.service";
import { AppointmentBookingService } from "../appointment/AppointmentBooking.service";
import { AppointmentPaymentService } from "../appointment/AppointmentPayment.service";
import { AppointmentDoctorService } from "../appointment/AppointmentDoctor.service";
import { DrugstorePaymentService } from "../payments/DrugstorePayment.service";
import { DoctorDirectoryService } from "../consultants/DoctorDirectory.service";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";

/**
 * Test data for the doctor app: appointment requests from several patients, in different states. Everything goes through the real booking,
 * payment and doctor services (so events, bell entries, chat threads and earnings are created exactly as in real use). Every appointment is
 * marked "[seed]" in additional_info, and the patients use seed.patientN@yopmail.com, so remove() can take it all away again.
 * Meant for staging only: the route is behind the internal signature check and SEED_ENABLED=true.
 */

const TAG = "[seed]";
const PASSWORD = "Seed#Patient2026";
const FIRST = ["Ada", "Bola", "Chidi", "Dayo", "Efe", "Funmi", "Gbenga", "Halima", "Ife", "Jide", "Kemi", "Lola", "Musa", "Ngozi", "Obi", "Peju", "Qudus", "Rita", "Sade", "Tunde"];
const LAST = ["Okafor", "Adeyemi", "Bello", "Nwosu", "Balogun", "Eze", "Ibrahim", "Okonkwo", "Salami", "Yusuf"];
const SYMPTOMS = [["Headache", "Fever"], ["Cough", "Sore throat"], ["Back pain"], ["Skin rash"], ["Stomach ache", "Nausea"], ["Fatigue"], ["Chest tightness"], ["Dizziness"]];

type Step = { n: number; patient: string; startsAt?: string; target: string; id?: number; ok: boolean; note?: string };
export type SeedRun = { runId: string; state: "running" | "done" | "failed"; startedAt: string; finishedAt?: string; error?: string; patients: string[]; changes: string[]; steps: Step[]; summary?: Record<string, number> };

let lastRun: SeedRun | null = null;
export const getLastSeedRun = () => lastRun;

const db = () => User.sequelize!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const planFor = (requests: number): string[] => {
	// about 60% stay pending (what the doctor has to answer); the rest are spread through the list to cover the other screens
	const others = [
		...Array(Math.round(requests * 0.16)).fill("confirmed"),
		...Array(Math.round(requests * 0.12)).fill("completed"),
		...Array(Math.round(requests * 0.08)).fill("declined"),
		...Array(Math.max(1, Math.round(requests * 0.04))).fill("cancelled"),
	] as string[];
	const plan: string[] = Array(requests).fill("pending");
	others.forEach((state, k) => {
		plan[Math.min(requests - 1, Math.floor(((k + 0.5) * requests) / others.length))] = state;
	});
	return plan;
};

const findDoctor = async (email: string): Promise<number> => {
	const doctor = await User.findOne({ where: { email: email.toLowerCase().trim() } });
	if (!doctor) throw new Error(`No account with email ${email}`);
	return Number(doctor.id);
};

/**
 * Fills in only what is missing so the test doctor can be booked: finished onboarding, a consultation rate and a speciality. What it changed is
 * written to the run's "changes" so nothing happens quietly.
 */
const makeBookable = async (doctorId: number, run: SeedRun) => {
	const [profile] = (await db().query(`SELECT onboarding_completed FROM doctor_profiles WHERE user_id = :id`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!profile) throw new Error("This account has no doctor profile, so it is not a doctor account.");
	if (!profile.onboarding_completed) {
		await db().query(`UPDATE doctor_profiles SET onboarding_completed = true, updated_at = now() WHERE user_id = :id`, { replacements: { id: doctorId } });
		run.changes.push("onboarding marked complete");
	}
	const [rate] = (await db().query(`SELECT id FROM doctor_consultation_rates WHERE doctor_id = :id AND is_active = true`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!rate) {
		await db().query(`INSERT INTO doctor_consultation_rates (doctor_id, amount_kobo, duration_minutes, is_active, created_at, updated_at) VALUES (:id, 500000, 60, true, now(), now())`, { replacements: { id: doctorId } });
		run.changes.push("consultation rate set to 5,000 naira per 60 minutes");
	}
	const [speciality] = (await db().query(`SELECT 1 AS ok FROM user_specialities us JOIN specialities s ON s.id = us.speciality_id WHERE us.user_id = :id AND us.is_active IS NOT FALSE AND s.is_active IS NOT FALSE`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!speciality) {
		const [general] = (await db().query(`SELECT id FROM specialities WHERE key = 'general-consultation' LIMIT 1`, { type: QueryTypes.SELECT })) as any[];
		if (general) {
			await db().query(`INSERT INTO user_specialities (user_id, speciality_id, is_active) VALUES (:id, :spec, true)`, { replacements: { id: doctorId, spec: general.id } });
			run.changes.push("speciality set to general consultation");
		}
	}
};

/** A consultant is listed only with opening hours, a rate and a speciality, so this is read after the hours are in place. */
const listedTypes = async (doctorId: number): Promise<string[]> => {
	await DoctorDirectoryService.refresh([doctorId]).catch((): void => undefined);
	const [row] = (await db().query(`SELECT consultation_type_keys, is_listed FROM doctor_directory WHERE doctor_id = :id`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!row?.is_listed) throw new Error("This doctor is not listed (needs a consultation rate, a speciality and finished onboarding). Set those in the doctor app first.");
	// the listing can carry category keys too; only keys that are real, active consultation types can be booked
	const active = ((await db().query(`SELECT key FROM consultation_types WHERE is_active = true`, { type: QueryTypes.SELECT })) as any[]).map((r) => String(r.key));
	return ((row.consultation_type_keys as string[]) || []).filter((key) => active.includes(key));
};

const ensurePatient = async (n: number): Promise<{ id: number; name: string; email: string }> => {
	const email = `seed.patient${n}@yopmail.com`;
	const firstName = FIRST[(n - 1) % FIRST.length];
	const lastName = LAST[(n - 1) % LAST.length];
	let user = await User.findOne({ where: { email } });
	if (!user) {
		await UserAuthService.register({ firstName, lastName, email, phoneNumber: `+23480${String(10000000 + n * 7919).slice(0, 8)}`, password: PASSWORD, confirmPassword: PASSWORD, role: "consumer" } as any);
		user = await User.findOne({ where: { email } });
	}
	if (!user) throw new Error(`Could not create ${email}`);
	await ensureSeedLogin(user);
	return { id: Number(user.id), name: `${firstName} ${lastName}`, email };
};

/** A seed patient must always be able to log in. A user row that lost its password record (a cleanup that could not remove the user) gets it back. */
const ensureSeedLogin = async (user: User): Promise<boolean> => {
	const auth = await UserAuth.findByUserId(Number(user.id));
	if (auth && auth.password) return false;
	const password = await UserAuth.encryptPassword(PASSWORD);
	if (auth) await auth.update({ password, emailVerified: true });
	else await UserAuth.new({ userId: Number(user.id), identifier: user.email, password, emailVerified: true } as any);
	return true;
};

export const repairSeedLogins = async (): Promise<{ checked: number; repaired: string[] }> => {
	const users = await User.findAll({ where: { email: { [Op.like]: "seed.patient%@yopmail.com" } } });
	const repaired: string[] = [];
	for (const user of users) if (await ensureSeedLogin(user)) repaired.push(user.email);
	return { checked: users.length, repaired };
};

const fundWallet = async (userId: number, amountKobo: number) => {
	await db().transaction(async (t) => {
		const wallet = await DrugstorePaymentService.lockWallet(userId, t);
		const balance = Number(wallet.balance) + amountKobo;
		await wallet.update({ balance }, { transaction: t });
		await DrugstoreWalletTransaction.create({ walletId: wallet.id, type: "credit", amount: amountKobo, balanceAfter: balance, reference: `seed-${crypto.randomBytes(8).toString("hex")}`, description: "Test credit (seed)", orderId: null, appointmentId: null, kind: "topup" } as any, { transaction: t });
	});
};

export const startSeed = (input: { doctorEmail: string; patients?: number; requests?: number }): SeedRun => {
	const run: SeedRun = { runId: crypto.randomBytes(4).toString("hex"), state: "running", startedAt: new Date().toISOString(), patients: [], changes: [], steps: [] };
	lastRun = run;
	void execute(run, input).catch((error) => {
		run.state = "failed";
		run.error = (error as Error).message;
		run.finishedAt = new Date().toISOString();
	});
	return run;
};

const execute = async (run: SeedRun, input: { doctorEmail: string; patients?: number; requests?: number }) => {
	const patientCount = Math.min(Math.max(Number(input.patients) || 10, 1), 30);
	const requests = Math.min(Math.max(Number(input.requests) || 25, 1), 60);
	const doctorId = await findDoctor(input.doctorEmail);

	// Without weekly hours there is nothing to book into: open Monday to Saturday, 09:00 to 17:00
	const [rules] = (await db().query(`SELECT count(*)::int AS n FROM doctor_availability_rules WHERE doctor_id = :id`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!rules.n) {
		const result = await AvailabilityService.replaceWeekly(doctorId, [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, ranges: [{ start: "09:00", end: "17:00" }] })));
		if (!result.status) throw new Error(`Could not set opening hours: ${result.message}`);
	}

	await makeBookable(doctorId, run);
	const doctor = { id: doctorId, types: await listedTypes(doctorId) };
	if (!doctor.types.length) throw new Error("This doctor offers no consultation types.");

	const patients = [];
	for (let n = 1; n <= patientCount; n += 1) {
		patients.push(await ensurePatient(n));
		run.patients.push(patients[n - 1].email);
	}

	const today = DateTime.now().setZone("Africa/Lagos");
	const free = await AvailabilityService.freeSlots(doctor.id, today.toFormat("yyyy-LL-dd"), today.plus({ days: 20 }).toFormat("yyyy-LL-dd"));
	const soonest = Date.now() + 3 * 3600_000; // a visit that will be moved around "now" must not collide with a slot that starts soon
	const slots: string[] = ((free.data as any)?.days || []).flatMap((day: any) => day.slots.map((slot: any) => slot.startsAt)).filter((startsAt: string) => new Date(startsAt).getTime() > soonest);
	if (slots.length < requests) throw new Error(`Only ${slots.length} free slots in the next 3 weeks, need ${requests}. Add opening hours or lower the number of requests.`);
	// spread the picks across the whole window instead of taking the earliest ones
	const stride = slots.length / requests;
	const picks = Array.from({ length: requests }, (_, i) => slots[Math.floor(i * stride)]);

	const plan = planFor(requests);
	for (let i = 0; i < requests; i += 1) {
		const patient = patients[i % patients.length];
		const target = plan[i];
		const step: Step = { n: i + 1, patient: patient.email, startsAt: picks[i], target, ok: false };
		run.steps.push(step);
		try {
			const booked = await AppointmentBookingService.book(patient.id, {
				doctorId: doctor.id,
				consultationType: doctor.types[i % doctor.types.length],
				patientKind: "self",
				patientName: patient.name,
				gender: i % 2 ? "female" : "male",
				age: 20 + ((i * 7) % 45),
				startsAt: picks[i],
				symptoms: SYMPTOMS[i % SYMPTOMS.length],
				additionalInfo: `${TAG} Test request ${i + 1} from ${patient.name}`,
			});
			if (!booked.status) throw new Error(`book: ${booked.message}`);
			const appointment = booked.data as any;
			const id = Number(appointment.appointmentId ?? appointment.id);
			step.id = id;

			await fundWallet(patient.id, Number(appointment.totalKobo ?? appointment.amounts?.totalKobo ?? 0) || 5_000_000);
			const paid = await AppointmentPaymentService.payWithWallet(patient.id, id);
			if (!paid.status) throw new Error(`pay: ${paid.message}`);

			if (target === "confirmed") await mustWork(AppointmentDoctorService.accept(doctor.id, id), "accept");
			if (target === "declined") await mustWork(AppointmentDoctorService.decline(doctor.id, id, "Seed: not available at this time"), "decline");
			if (target === "cancelled") await mustWork(AppointmentBookingService.cancel(patient.id, id, { reasonCode: "personal_reasons" }), "cancel");
			if (target === "completed") {
				await mustWork(AppointmentDoctorService.accept(doctor.id, id), "accept");
				// Put the visit around "now" so the real start and complete steps accept it, then move the finished visit back into the past
				await db().query(`UPDATE appointments SET schedule_date = now() - interval '20 minutes', ends_at = now() + interval '40 minutes' WHERE id = :id`, { replacements: { id } });
				await mustWork(AppointmentDoctorService.start(doctor.id, id), "start");
				await mustWork(AppointmentDoctorService.complete(doctor.id, id), "complete");
				const back = `${1 + i} days`;
				await db().query(
					`UPDATE appointments SET schedule_date = schedule_date - :back::interval, ends_at = ends_at - :back::interval, started_at = started_at - :back::interval, completed_at = completed_at - :back::interval, paid_at = paid_at - :back::interval, accepted_at = accepted_at - :back::interval WHERE id = :id`,
					{ replacements: { id, back } }
				);
				await db().query(`UPDATE doctor_earnings SET created_at = created_at - :back::interval WHERE appointment_id = :id`, { replacements: { id, back } });
			}
			step.ok = true;
		} catch (error) {
			step.note = (error as Error).message;
		}
		await sleep(50);
	}

	run.summary = run.steps.reduce<Record<string, number>>((acc, step) => {
		const key = step.ok ? step.target : "failed";
		acc[key] = (acc[key] || 0) + 1;
		return acc;
	}, {});
	run.state = "done";
	run.finishedAt = new Date().toISOString();
};

const mustWork = async (call: Promise<{ status: boolean; message?: string }>, label: string) => {
	const result = await call;
	if (!result.status) throw new Error(`${label}: ${result.message}`);
};

/** Removes everything the seed made: appointments tagged [seed] and what hangs off them, then the seed patients (when nothing else uses them). */
export const removeSeed = async (): Promise<Record<string, number>> => {
	const out: Record<string, number> = {};
	const ids = ((await db().query(`SELECT id FROM appointments WHERE additional_info LIKE :tag`, { replacements: { tag: `${TAG}%` }, type: QueryTypes.SELECT })) as any[]).map((row) => Number(row.id));
	const patientIds = ((await db().query(`SELECT id FROM users WHERE email LIKE 'seed.patient%@yopmail.com'`, { type: QueryTypes.SELECT })) as any[]).map((row) => Number(row.id));
	const run = async (key: string, sql: string, replacements: Record<string, unknown>) => {
		try {
			const [, meta] = (await db().query(sql, { replacements })) as any;
			out[key] = Number(meta?.rowCount ?? 0);
		} catch (error) {
			out[key] = -1;
			out[`${key}Error`] = 0;
			console.warn(`[Seed] cleanup ${key}:`, (error as Error).message);
		}
	};
	if (ids.length) {
		await run("notifications", `DELETE FROM doctor_notifications WHERE appointment_id IN (:ids)`, { ids });
		await run("earnings", `DELETE FROM doctor_earnings WHERE appointment_id IN (:ids)`, { ids });
		await run("refunds", `DELETE FROM drugstore_refunds WHERE appointment_id IN (:ids)`, { ids });
		await run("walletTransactions", `DELETE FROM drugstore_wallet_transactions WHERE appointment_id IN (:ids)`, { ids });
		await run("messages", `DELETE FROM messages WHERE appointment_id IN (:ids)`, { ids });
		await run("events", `DELETE FROM appointment_events WHERE appointment_id IN (:ids)`, { ids });
		await run("appointments", `DELETE FROM appointments WHERE id IN (:ids)`, { ids });
	}
	if (patientIds.length) {
		await run("conversations", `DELETE FROM conversations WHERE patient_id IN (:patientIds)`, { patientIds });
		await run("seedPatientCredits", `DELETE FROM drugstore_wallet_transactions WHERE description = 'Test credit (seed)'`, {});
		await run("payments", `DELETE FROM drugstore_payments WHERE user_id IN (:patientIds) AND purpose = 'appointment'`, { patientIds });
		await run("wallets", `DELETE FROM drugstore_wallets WHERE user_id IN (:patientIds)`, { patientIds });
		await run("userTokens", `DELETE FROM user_tokens WHERE user_id IN (:patientIds)`, { patientIds });
		await run("patientProfiles", `DELETE FROM user_profiles WHERE user_id IN (:patientIds)`, { patientIds });
		await run("patientAuth", `DELETE FROM user_auths WHERE user_id IN (:patientIds)`, { patientIds });
		await run("patients", `DELETE FROM users WHERE id IN (:patientIds)`, { patientIds });
	}
	return out;
};

const DEFAULT_TYPES = ["general-consultation", "dental", "mental-health", "eye-care"];

/**
 * Makes one doctor account show up with consultation types, so the patient app can be tested against it: the chosen specialities (each one is a
 * consultation type), a rate, weekly hours and finished onboarding. Only fills what is missing and never books anything; what it changed is returned.
 */
export const prepareDoctor = async (email: string, typeKeys?: string[]) => {
	const doctorId = await findDoctor(email);
	const changes: string[] = [];
	const run = { changes } as SeedRun;
	const keys = (typeKeys && typeKeys.length ? typeKeys : DEFAULT_TYPES).map((key) => String(key).trim()).filter(Boolean);
	const known = (await db().query(`SELECT id, key FROM specialities WHERE key IN (:keys) AND is_active IS NOT FALSE`, { replacements: { keys }, type: QueryTypes.SELECT })) as any[];
	const unknown = keys.filter((key) => !known.some((row) => row.key === key));
	if (!known.length) throw new Error(`None of these are active consultation types: ${keys.join(", ")}`);

	const [rules] = (await db().query(`SELECT count(*)::int AS n FROM doctor_availability_rules WHERE doctor_id = :id`, { replacements: { id: doctorId }, type: QueryTypes.SELECT })) as any[];
	if (!rules.n) {
		const result = await AvailabilityService.replaceWeekly(doctorId, [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, ranges: [{ start: "09:00", end: "17:00" }] })));
		if (!result.status) throw new Error(`Could not set opening hours: ${result.message}`);
		changes.push("weekly hours set to Monday to Saturday, 09:00 to 17:00");
	}
	for (const row of known) {
		const [have] = (await db().query(`SELECT id FROM user_specialities WHERE user_id = :id AND speciality_id = :spec`, { replacements: { id: doctorId, spec: row.id }, type: QueryTypes.SELECT })) as any[];
		if (have) {
			await db().query(`UPDATE user_specialities SET is_active = true WHERE id = :rowId`, { replacements: { rowId: have.id } });
		} else {
			await db().query(`INSERT INTO user_specialities (user_id, speciality_id, is_active) VALUES (:id, :spec, true)`, { replacements: { id: doctorId, spec: row.id } });
			changes.push(`added consultation type ${row.key}`);
		}
	}
	// after the chosen types are in, so it does not add a default one
	await makeBookable(doctorId, run);

	const types = await listedTypes(doctorId);
	return { doctorId, consultationTypes: types, unknownKeys: unknown, changes };
};

/**
 * Appointments that start in a few minutes, for testing the reminders, the Start button and the doctor's "today" screens. Booking cannot be
 * done that close to the start (there is a minimum lead time), so each one is booked into a normal free slot through the real booking, payment and
 * accept steps, then moved to start N minutes from now. Tagged "[seed]", so the usual DELETE removes them.
 */
export const seedStartingSoon = async (email: string, minutesList: number[], target: "confirmed" | "pending") => {
	const doctorId = await findDoctor(email);
	const run = { changes: [] } as unknown as SeedRun;
	await makeBookable(doctorId, run);
	const types = await listedTypes(doctorId);
	if (!types.length) throw new Error("This doctor offers no consultation types. Call doctor-ready first.");

	const today = DateTime.now().setZone("Africa/Lagos");
	const free = await AvailabilityService.freeSlots(doctorId, today.toFormat("yyyy-LL-dd"), today.plus({ days: 10 }).toFormat("yyyy-LL-dd"));
	const soonest = Date.now() + 3 * 3600_000;
	const slots: string[] = ((free.data as any)?.days || []).flatMap((day: any) => day.slots.map((slot: any) => slot.startsAt)).filter((startsAt: string) => new Date(startsAt).getTime() > soonest);
	if (slots.length < minutesList.length) throw new Error("Not enough free slots to book from. Add opening hours first.");

	// Book, pay and accept everything first (each in its own normal slot), then move them, the latest first
	const booked: Array<{ id: number; minutes: number }> = [];
	for (let i = 0; i < minutesList.length; i += 1) {
		const minutes = minutesList[i];
		const patient = await ensurePatient(i + 1);
		const result = await AppointmentBookingService.book(patient.id, {
			doctorId,
			consultationType: types[i % types.length],
			patientKind: "self",
			patientName: patient.name,
			gender: i % 2 ? "female" : "male",
			age: 25 + i * 6,
			startsAt: slots[i * 2],
			symptoms: SYMPTOMS[i % SYMPTOMS.length],
			additionalInfo: `${TAG} Starts in ${minutes} minutes`,
		});
		if (!result.status) throw new Error(`book: ${result.message}`);
		const appointment = result.data as any;
		const id = Number(appointment.appointmentId ?? appointment.id);
		await fundWallet(patient.id, Number(appointment.totalKobo ?? appointment.amounts?.totalKobo ?? 0) || 5_000_000);
		await mustWork(AppointmentPaymentService.payWithWallet(patient.id, id), "pay");
		if (target === "confirmed") await mustWork(AppointmentDoctorService.accept(doctorId, id), "accept");
		booked.push({ id, minutes });
	}

	// One doctor cannot be in two visits at once, so a visit that would still be running when the next one starts is cut short
	const created: Array<Record<string, unknown>> = [];
	const byLatest = [...booked].sort((x, y) => y.minutes - x.minutes);
	let nextStart: number | null = null;
	for (const item of byLatest) {
		await db().query(
			`UPDATE appointments
			    SET ends_at = least(now() + make_interval(mins => :minutes) + (ends_at - schedule_date), CASE WHEN CAST(:next AS int) IS NULL THEN 'infinity'::timestamptz ELSE now() + make_interval(mins => CAST(:next AS int) - 1) END),
			        schedule_date = now() + make_interval(mins => :minutes), updated_at = now()
			  WHERE id = :id`,
			{ replacements: { id: item.id, minutes: item.minutes, next: nextStart } }
		);
		nextStart = item.minutes;
		const [row] = (await db().query(`SELECT id, status, schedule_date, ends_at, patient_name FROM appointments WHERE id = :id`, { replacements: { id: item.id }, type: QueryTypes.SELECT })) as any[];
		created.unshift({ appointmentId: item.id, status: row.status, patient: row.patient_name, startsAt: row.schedule_date, endsAt: row.ends_at, startsInMinutes: item.minutes });
	}
	return { doctorId, created };
};
