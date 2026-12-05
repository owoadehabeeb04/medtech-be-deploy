import { QueryTypes, Transaction } from "sequelize";
import { applicationConfig } from "../../config";
import { DoctorEarning } from "./DoctorEarning.model";

const db = () => DoctorEarning.sequelize!;
const holdMs = () => Math.max(Number(applicationConfig.finance?.earningsHoldHours ?? 24), 0) * 3600 * 1000;

export type EarningReason = "completed" | "late_cancellation";

export interface ReleaseSummary {
	released: number;
	amountKobo: number;
}

export class DoctorEarningsService {
	/**
	 * Record what the doctor earned from one consultation. Called INSIDE the transaction that completes (or late-cancels) the appointment, so
	 * the two can never disagree. Safe to call twice: the unique appointment_id turns the second call into a no-op.
	 */
	static async record(
		input: { doctorId: number; appointmentId: number; amountKobo: number; reason: EarningReason },
		transaction: Transaction,
		now: Date = new Date()
	): Promise<boolean> {
		if (!Number.isInteger(input.amountKobo) || input.amountKobo <= 0) return false;
		const releaseAt = new Date(now.getTime() + holdMs());
		const [rows]: any = await db().query(
			`INSERT INTO doctor_earnings (doctor_id, appointment_id, amount_kobo, status, reason, release_at, created_at, updated_at)
			 VALUES (:doctorId, :appointmentId, :amountKobo, 'pending', :reason, :releaseAt, now(), now())
			 ON CONFLICT (appointment_id) DO NOTHING RETURNING id`,
			{ replacements: { ...input, releaseAt }, transaction }
		);
		return Array.isArray(rows) ? rows.length > 0 : false;
	}

	/**
	 * Move earnings whose hold has ended into the doctors' wallets, set-based so a big backlog drains fast. Each transaction claims up to
	 * `batch` earnings in ONE statement (SKIP LOCKED, so two workers never take the same row), locks the affected wallet rows in doctor order,
	 * and writes all ledger rows and balances in bulk. Lock order is earning rows, then wallet rows (by doctor id); a withdrawal only takes one
	 * wallet row, so they cannot deadlock. A run stops after `budgetMs` so one run never hogs a worker for long.
	 */
	static async releaseDue(now: Date = new Date(), batch = 2000, budgetMs = 45000): Promise<ReleaseSummary> {
		const summary: ReleaseSummary = { released: 0, amountKobo: 0 };
		const started = Date.now();
		while (Date.now() - started < budgetMs) {
			const done = await db().transaction(async (t) => {
				const [claimed]: any = await db().query(
					`UPDATE doctor_earnings SET status = 'available', released_at = now(), updated_at = now()
					  WHERE id IN (SELECT id FROM doctor_earnings WHERE status = 'pending' AND release_at <= :now
					                ORDER BY release_at, id LIMIT :batch FOR UPDATE SKIP LOCKED)
					RETURNING id, doctor_id, appointment_id, amount_kobo, reason`,
					{ replacements: { now, batch }, transaction: t }
				);
				const earnings: any[] = (claimed as any[]).map((r) => ({ ...r, doctor_id: Number(r.doctor_id), appointment_id: Number(r.appointment_id), amount_kobo: Number(r.amount_kobo) }));
				if (earnings.length === 0) return 0;
				earnings.sort((a, b) => a.doctor_id - b.doctor_id || a.id - b.id);

				const doctorIds = [...new Set(earnings.map((e) => e.doctor_id))];
				await db().query(
					`INSERT INTO doctor_wallets (id, doctor_id, available_kobo, created_at, updated_at)
					 SELECT gen_random_uuid(), d, 0, now(), now() FROM unnest(ARRAY[:doctorIds]::int[]) AS d
					 ON CONFLICT (doctor_id) DO NOTHING`,
					{ replacements: { doctorIds }, transaction: t }
				);
				const wallets: any[] = await db().query(
					`SELECT doctor_id, available_kobo FROM doctor_wallets WHERE doctor_id IN (:doctorIds) ORDER BY doctor_id FOR UPDATE`,
					{ replacements: { doctorIds }, type: QueryTypes.SELECT, transaction: t }
				);
				const balances = new Map<number, number>(wallets.map((w) => [Number(w.doctor_id), Number(w.available_kobo)]));
				const names = new Map<number, string>();
				const apptIds = earnings.map((e) => e.appointment_id);
				const nameRows: any[] = await db().query(`SELECT id, patient_name FROM appointments WHERE id IN (:apptIds)`, { replacements: { apptIds }, type: QueryTypes.SELECT, transaction: t });
				for (const r of nameRows) names.set(Number(r.id), r.patient_name || "Patient");

				const docs: number[] = [], amounts: number[] = [], afters: number[] = [], refs: string[] = [], appts: number[] = [], descs: string[] = [];
				for (const e of earnings) {
					const after = (balances.get(e.doctor_id) || 0) + e.amount_kobo;
					balances.set(e.doctor_id, after);
					docs.push(e.doctor_id); amounts.push(e.amount_kobo); afters.push(after); refs.push(`earn:${e.appointment_id}`); appts.push(e.appointment_id);
					descs.push(`${names.get(e.appointment_id) || "Patient"} ${e.reason === "late_cancellation" ? "Late cancellation fee" : "Consultation fee"}`);
				}
				await db().query(
					`INSERT INTO doctor_wallet_transactions (doctor_id, type, kind, amount_kobo, balance_after_kobo, reference, appointment_id, description, created_at)
					 SELECT d, 'credit', 'earning', a, b, r, p, ds, now()
					   FROM unnest(ARRAY[:docs]::int[], ARRAY[:amounts]::bigint[], ARRAY[:afters]::bigint[], ARRAY[:refs]::text[], ARRAY[:appts]::int[], ARRAY[:descs]::text[]) AS x(d, a, b, r, p, ds)`,
					{ replacements: { docs, amounts, afters, refs, appts, descs }, transaction: t }
				);
				const ids = [...balances.keys()];
				await db().query(
					`UPDATE doctor_wallets w SET available_kobo = x.b, updated_at = now()
					   FROM unnest(ARRAY[:ids]::int[], ARRAY[:vals]::bigint[]) AS x(d, b) WHERE w.doctor_id = x.d`,
					{ replacements: { ids, vals: ids.map((id) => balances.get(id)) }, transaction: t }
				);
				summary.released += earnings.length;
				summary.amountKobo += earnings.reduce((s, e) => s + e.amount_kobo, 0);
				return earnings.length;
			});
			if (done < batch) break;
		}
		return summary;
	}
}
