import { QueryTypes } from "sequelize";
import { ApiResponse } from "../../utils/common.dto";
import { clampLimit, decodeCursor, encodeCursor, keysetPredicate, orderBy, SortColumn } from "../consultants/Consultants.service";
import { DoctorWithdrawal } from "./DoctorWithdrawal.model";
import { DoctorWithdrawalService, serializeWithdrawal } from "./DoctorWithdrawal.service";
import { FinanceError } from "./FinanceError";

const db = () => DoctorWithdrawal.sequelize!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Newest first; created_at is compared as text from the database so microseconds are never lost to a JavaScript Date. */
const LEDGER_SORT: SortColumn[] = [
	{ column: "t.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_at_raw" },
	{ column: "t.id", direction: "DESC", cast: "int", rowKey: "id" },
];
const WITHDRAWAL_SORT: SortColumn[] = [
	{ column: "w.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_at_raw" },
	{ column: "w.id", direction: "DESC", cast: "uuid", rowKey: "id" },
];

export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (match) => "\\" + match);

const serializeLedgerRow = (row: any) => ({
	id: Number(row.id),
	kind: row.kind,
	title: row.description,
	counterpartyName: row.patient_name || null,
	counterpartyImage: row.patient_image || null,
	direction: row.type,
	amountKobo: Number(row.amount_kobo),
	balanceAfterKobo: Number(row.balance_after_kobo),
	appointmentId: row.appointment_id ? Number(row.appointment_id) : null,
	withdrawalId: row.withdrawal_id || null,
	createdAt: row.created_at,
});

export class FinancesService {
	static async summary(doctorId: number): Promise<ApiResponse> {
		const [wallet]: any[] = await db().query(`SELECT available_kobo FROM doctor_wallets WHERE doctor_id = :doctorId`, { replacements: { doctorId }, type: QueryTypes.SELECT });
		const [pending]: any[] = await db().query(`SELECT COALESCE(SUM(amount_kobo), 0) AS total, COUNT(*) AS count, MIN(release_at) AS next_release FROM doctor_earnings WHERE doctor_id = :doctorId AND status = 'pending'`, { replacements: { doctorId }, type: QueryTypes.SELECT });
		const [inFlight]: any[] = await db().query(`SELECT id FROM doctor_withdrawals WHERE doctor_id = :doctorId AND status = 'pending' LIMIT 1`, { replacements: { doctorId }, type: QueryTypes.SELECT });
		const availableKobo = wallet ? Number(wallet.available_kobo) : 0;

		let canWithdraw = availableKobo > 0 && !inFlight;
		let reason: string | null = null;
		if (inFlight) reason = "You have a withdrawal being processed. You can start another when it finishes.";
		else if (availableKobo <= 0) reason = Number(pending.total) > 0 ? "Your earnings become available for withdrawal 24 hours after each consultation." : "You have no money to withdraw yet.";
		if (!canWithdraw && !reason) canWithdraw = false;

		const recent = await this.ledger(doctorId, { limit: 5 });
		return {
			status: true,
			code: 200,
			message: "Finances retrieved successfully",
			data: {
				currency: "NGN",
				availableKobo,
				pendingKobo: Number(pending.total),
				pendingCount: Number(pending.count),
				nextReleaseAt: pending.next_release || null,
				canWithdraw,
				reason,
				recent: recent.items,
			},
		};
	}

	private static async ledger(doctorId: number, input: { q?: string; cursor?: string; limit?: number }): Promise<{ items: any[]; nextCursor: string | null }> {
		const limit = clampLimit(input.limit);
		const replacements: Record<string, unknown> = { doctorId, limit: limit + 1 };
		const where = ["t.doctor_id = :doctorId"];

		if (input.cursor) {
			const values = decodeCursor(input.cursor, LEDGER_SORT);
			if (!values) throw new FinanceError(400, "That cursor is not valid. Start again from the first page.", "BAD_CURSOR");
			where.push(keysetPredicate(LEDGER_SORT, values, replacements));
		}
		const q = (input.q || "").trim().slice(0, 60);
		if (q) {
			where.push(`t.description ILIKE :q`);
			replacements.q = `%${escapeLike(q)}%`;
		}

		const rows: any[] = await db().query(
			`SELECT t.id, t.type, t.kind, t.amount_kobo, t.balance_after_kobo, t.description, t.appointment_id, t.withdrawal_id, t.created_at, t.created_at::text AS created_at_raw,
			        a.patient_name, coalesce(nullif(up.profile_image, ''), nullif(u.profile_picture, '')) AS patient_image
			   FROM doctor_wallet_transactions t
			   LEFT JOIN appointments a ON a.id = t.appointment_id
			   LEFT JOIN users u ON u.id = a.appointment_booked_by
			   LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by
			  WHERE ${where.join(" AND ")}
			  ORDER BY ${orderBy(LEDGER_SORT)}
			  LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		);
		const page = rows.slice(0, limit);
		const last = page[page.length - 1];
		const nextCursor = rows.length > limit && last ? encodeCursor(LEDGER_SORT.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null;
		return { items: page.map(serializeLedgerRow), nextCursor };
	}

	static async transactions(doctorId: number, query: { q?: string; cursor?: string; limit?: number }): Promise<ApiResponse> {
		const result = await this.ledger(doctorId, query);
		return { status: true, code: 200, message: "Transactions retrieved successfully", data: result };
	}

	static async withdrawals(doctorId: number, query: { cursor?: string; limit?: number }): Promise<ApiResponse> {
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { doctorId, limit: limit + 1 };
		const where = ["w.doctor_id = :doctorId"];
		if (query.cursor) {
			const values = decodeCursor(query.cursor, WITHDRAWAL_SORT);
			if (!values) throw new FinanceError(400, "That cursor is not valid. Start again from the first page.", "BAD_CURSOR");
			where.push(keysetPredicate(WITHDRAWAL_SORT, values, replacements));
		}
		const rows: any[] = await db().query(
			`SELECT w.id, w.created_at::text AS created_at_raw FROM doctor_withdrawals w WHERE ${where.join(" AND ")} ORDER BY ${orderBy(WITHDRAWAL_SORT)} LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		);
		const page = rows.slice(0, limit);
		const items = page.length ? await DoctorWithdrawal.findAll({ where: { id: page.map((row) => row.id) } }) : [];
		const byId = new Map(items.map((item) => [item.id, item]));
		const last = page[page.length - 1];
		const nextCursor = rows.length > limit && last ? encodeCursor([String(last.created_at_raw), String(last.id)]) : null;
		return { status: true, code: 200, message: "Withdrawals retrieved successfully", data: { items: page.map((row) => serializeWithdrawal(byId.get(row.id)!)), nextCursor } };
	}

	static async withdrawal(doctorId: number, id: string): Promise<ApiResponse> {
		if (!UUID.test(id)) return { status: false, code: 404, message: "We could not find that withdrawal." };
		const row = await DoctorWithdrawal.findOne({ where: { id, doctorId } });
		if (!row) return { status: false, code: 404, message: "We could not find that withdrawal." };
		return { status: true, code: 200, message: "Withdrawal retrieved successfully", data: serializeWithdrawal(row) };
	}

	static quote = DoctorWithdrawalService.quote.bind(DoctorWithdrawalService);
}
