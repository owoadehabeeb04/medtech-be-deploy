import { QueryTypes } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { DEFAULT_TIMEZONE } from "../appointment/appointment-time";
import { clampLimit, decodeCursor, encodeCursor, keysetPredicate, orderBy, SortColumn } from "../consultants/Consultants.service";
import { DrugstoreWallet } from "../drugstore/DrugstoreWallet.model";
import { escapeLike } from "../finances/Finances.service";
import { FinanceError } from "../finances/FinanceError";
import { isPagaCheckoutConfigured } from "../../service/Payments/PagaClients";
import { DateTime } from "luxon";

const db = () => DrugstoreWallet.sequelize!;

const SORT: SortColumn[] = [
	{ column: "t.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_at_raw" },
	{ column: "t.id", direction: "DESC", cast: "uuid", rowKey: "id" },
];

export type WalletKind = "topup" | "consultation_fee" | "consultation_refund" | "order_payment" | "order_refund" | "health_package" | "health_package_refund" | "other";

/** Which day a line belongs to, in the app's time zone ("Today", "Yesterday" or older). Pure, so it can be tested without a database. */
export const dayGroup = (createdAt: Date, now: Date = new Date(), zone: string = DEFAULT_TIMEZONE): { localDate: string; group: "today" | "yesterday" | "older" } => {
	const when = DateTime.fromJSDate(createdAt, { zone });
	const today = DateTime.fromJSDate(now, { zone }).startOf("day");
	const day = when.startOf("day");
	const diffDays = Math.round(today.diff(day, "days").days);
	return { localDate: when.toFormat("yyyy-LL-dd"), group: diffDays <= 0 ? "today" : diffDays === 1 ? "yesterday" : "older" };
};

const TITLES: Record<string, string> = {
	topup: "Wallet Top-up",
	consultation_fee: "Consultation fee",
	consultation_refund: "Consultation refund",
	order_payment: "Drugstore order",
	order_refund: "Order refund",
	health_package: "Health package",
	health_package_refund: "Health package refund",
	other: "Wallet transaction",
};

const serialize = (row: any, now: Date) => {
	const kind: WalletKind = row.kind_resolved;
	const createdAt = new Date(row.created_at);
	let title = TITLES[kind] || TITLES.other;
	let subtitle: string | null = null;
	let image: string | null = null;

	if (kind === "consultation_fee" || kind === "consultation_refund") {
		subtitle = row.doctor_name ? (/^dr\.?\s/i.test(row.doctor_name) ? row.doctor_name : `Dr ${row.doctor_name}`) : null;
		image = row.doctor_image || null;
	} else if (kind === "order_payment" || kind === "order_refund") {
		if (row.first_item) {
			title = Number(row.item_count) > 1 ? `${row.first_item} +${Number(row.item_count) - 1} more` : row.first_item;
			if (kind === "order_refund") subtitle = "Order refund";
		}
		image = row.first_item_image || null;
	} else if (kind === "health_package" || kind === "health_package_refund") {
		subtitle = typeof row.description === "string" ? row.description.replace(/^Health package:\s*/i, "").replace(/\s*\([A-Z0-9]+\)\s*$/, "") || null : null;
	} else if (kind === "topup") {
		subtitle = "Top-up";
	}

	return {
		id: row.id,
		kind,
		title,
		subtitle,
		direction: row.type as "credit" | "debit",
		amountKobo: Number(row.amount),
		createdAt,
		image,
		appointmentId: row.appointment_id ? Number(row.appointment_id) : null,
		orderId: row.order_id || null,
		...dayGroup(createdAt, now),
	};
};

export class WalletViewService {
	private static async walletId(userId: number): Promise<string | null> {
		const [row]: any[] = await db().query(`SELECT id, balance FROM drugstore_wallets WHERE user_id = :userId`, { replacements: { userId }, type: QueryTypes.SELECT });
		return row ? row.id : null;
	}

	static async lines(userId: number, input: { q?: string; cursor?: string; limit?: number }): Promise<{ items: any[]; nextCursor: string | null }> {
		const walletId = await this.walletId(userId);
		if (!walletId) return { items: [], nextCursor: null };

		const limit = clampLimit(input.limit);
		const replacements: Record<string, unknown> = { walletId, limit: limit + 1 };
		const where = ["t.wallet_id = :walletId"];
		if (input.cursor) {
			const values = decodeCursor(input.cursor, SORT);
			if (!values) throw new FinanceError(400, "That cursor is not valid. Start again from the first page.", "BAD_CURSOR");
			where.push(keysetPredicate(SORT, values, replacements));
		}
		const q = (input.q || "").trim().slice(0, 60);
		if (q) {
			// Matches what the person sees on the line: our description, the doctor, or an item in the order
			where.push(`(t.description ILIKE :q OR dd.display_name ILIKE :q OR it.first_item ILIKE :q)`);
			replacements.q = `%${escapeLike(q)}%`;
		}

		const rows: any[] = await db().query(
			`SELECT t.id, t.type, t.amount, t.description, t.order_id, t.appointment_id, t.created_at, t.created_at::text AS created_at_raw,
			        COALESCE(t.kind, CASE
			          WHEN t.appointment_id IS NOT NULL THEN CASE WHEN t.type = 'credit' THEN 'consultation_refund' ELSE 'consultation_fee' END
			          WHEN t.order_id IS NOT NULL THEN CASE WHEN t.type = 'credit' THEN 'order_refund' ELSE 'order_payment' END
			          WHEN t.description ILIKE 'Health package:%' THEN 'health_package'
			          WHEN t.type = 'credit' THEN 'topup' ELSE 'other' END) AS kind_resolved,
			        dd.display_name AS doctor_name, dd.profile_image AS doctor_image,
			        it.first_item, it.first_item_image, it.item_count
			   FROM drugstore_wallet_transactions t
			   LEFT JOIN appointments a ON a.id = t.appointment_id
			   LEFT JOIN doctor_directory dd ON dd.doctor_id = a.medic_id
			   LEFT JOIN LATERAL (
			        SELECT (array_agg(i.product_name_snapshot ORDER BY i.created_at, i.id))[1] AS first_item,
			               (array_agg(i.image_url_snapshot ORDER BY i.created_at, i.id))[1] AS first_item_image,
			               COUNT(*) AS item_count
			          FROM drugstore_order_items i WHERE i.order_id = t.order_id) it ON t.order_id IS NOT NULL
			  WHERE ${where.join(" AND ")}
			  ORDER BY ${orderBy(SORT)}
			  LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		);
		const page = rows.slice(0, limit);
		const last = page[page.length - 1];
		const nextCursor = rows.length > limit && last ? encodeCursor(SORT.map((item) => String(last[item.rowKey]))) : null;
		const now = new Date();
		return { items: page.map((row) => serialize(row, now)), nextCursor };
	}

	static async summary(userId: number): Promise<ApiResponse> {
		const [wallet]: any[] = await db().query(`SELECT balance, currency FROM drugstore_wallets WHERE user_id = :userId`, { replacements: { userId }, type: QueryTypes.SELECT });
		const recent = await this.lines(userId, { limit: 5 });
		return {
			status: true,
			code: 200,
			message: "Wallet retrieved successfully",
			data: { currency: wallet?.currency || "NGN", balanceKobo: wallet ? Number(wallet.balance) : 0, recent: recent.items, voucherEnabled: false },
		};
	}

	static async transactions(userId: number, query: { q?: string; cursor?: string; limit?: number }): Promise<ApiResponse> {
		return { status: true, code: 200, message: "Transactions retrieved successfully", data: await this.lines(userId, query) };
	}

	static async topUpOptions(userId: number): Promise<ApiResponse> {
		const finance = applicationConfig.finance!;
		const cards: any[] = await db().query(`SELECT id, last4, card_type, bank FROM drugstore_saved_cards WHERE user_id = :userId ORDER BY is_default DESC, created_at DESC LIMIT 10`, { replacements: { userId }, type: QueryTypes.SELECT });
		return {
			status: true,
			code: 200,
			message: "Top-up options retrieved successfully",
			data: {
				presetsKobo: finance.topUpPresetsKobo,
				minKobo: finance.topUpMinKobo,
				maxKobo: finance.topUpMaxKobo,
				methods: [{ key: "paga_checkout", label: "Pay with card or bank transfer", available: isPagaCheckoutConfigured() }],
				// Cards saved before the move to Paga cannot be charged by Paga yet
				savedCards: cards.map((card) => ({ id: card.id, last4: card.last4, cardType: card.card_type, bank: card.bank, usable: false })),
				payForMe: { available: false },
			},
		};
	}
}
