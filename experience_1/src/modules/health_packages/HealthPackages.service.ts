import { QueryTypes, Transaction } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import { cached } from "../../utils/cache";
import { newBookingCode } from "../appointment/AppointmentPolicy";
import { clampLimit, decodeCursor, encodeCursor, keysetPredicate, orderBy, SortColumn } from "../consultants/Consultants.service";
import { DrugstoreWalletTransaction } from "../drugstore/DrugstoreWalletTransaction.model";
import { DrugstorePayment } from "../payments/DrugstorePayment.model";
import { DrugstorePaymentService, PAGA_PROVIDER, PaymentUnavailableError, SettleResult, UNAVAILABLE_MESSAGE, referenceFor } from "../payments/DrugstorePayment.service";
import { User } from "../users/User.model";
import { HealthPackagePurchase } from "./HealthPackagePurchase.model";

const db = () => HealthPackagePurchase.sequelize!;
const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });
const pgCode = (error: any): string | undefined => error?.parent?.code || error?.original?.code || error?.code;

const LIST_SORTS: Record<string, SortColumn[]> = {
	default: [
		{ column: "p.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_raw" },
		{ column: "p.id", direction: "DESC", cast: "int", rowKey: "id" },
	],
	price_asc: [
		{ column: "p.price_kobo", direction: "ASC", cast: "int", rowKey: "price_kobo" },
		{ column: "p.id", direction: "ASC", cast: "int", rowKey: "id" },
	],
	price_desc: [
		{ column: "p.price_kobo", direction: "DESC", cast: "int", rowKey: "price_kobo" },
		{ column: "p.id", direction: "ASC", cast: "int", rowKey: "id" },
	],
};

const MINE_SORT: SortColumn[] = [
	{ column: "u.paid_at", direction: "DESC", cast: "timestamptz", rowKey: "paid_raw" },
	{ column: "u.id", direction: "DESC", cast: "uuid", rowKey: "id" },
];

const cardOf = (row: any) => ({
	id: Number(row.id),
	title: row.title,
	priceKobo: Number(row.price_kobo),
	coverImageUrl: row.cover_image_url,
	soldCount: Number(row.sold_count),
	consultant: { doctorId: Number(row.doctor_id), name: row.display_name },
});

const purchaseOf = (row: any) => ({
	id: row.id,
	code: row.code,
	status: row.status,
	package: { id: Number(row.package_id), title: row.title },
	consultant: { doctorId: Number(row.doctor_id), name: row.display_name || null },
	amountKobo: Number(row.amount_kobo),
	paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
	// the file is only given to someone who has paid
	attachmentUrl: row.status === "paid" ? row.attachment_url || null : null,
});

export class HealthPackagesService {
	// ------------------------------------------------------------------------------------------------------ browsing

	static async list(query: Record<string, any>): Promise<ApiResponse> {
		const sortName = typeof query.sort === "string" && query.sort ? query.sort : "default";
		const sort = LIST_SORTS[sortName];
		if (!sort) return fail(400, `sort must be one of: ${Object.keys(LIST_SORTS).join(", ")}`);
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { limit: limit + 1 };
		const where = ["p.is_active = true", "p.deleted_at IS NULL", "d.is_listed"];
		let doctorId: number | null = null;
		if (query.doctorId !== undefined && query.doctorId !== "") {
			doctorId = Number(query.doctorId);
			if (!Number.isInteger(doctorId) || doctorId <= 0) return fail(400, "doctorId must be a positive whole number");
			where.push("p.doctor_id = :doctorId");
			replacements.doctorId = doctorId;
		}
		const totalSql = `SELECT count(*)::int AS n FROM doctor_health_packages p JOIN doctor_directory d ON d.doctor_id = p.doctor_id WHERE ${where.join(" AND ")}`;
		const totalReplacements = { ...replacements };

		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this list and sort");
			where.push(keysetPredicate(sort, values, replacements));
		}
		const rows = (await db().query(
			`SELECT p.id, p.title, p.price_kobo, p.cover_image_url, p.sold_count, p.created_at::text AS created_raw, d.doctor_id, d.display_name
			   FROM doctor_health_packages p JOIN doctor_directory d ON d.doctor_id = p.doctor_id
			  WHERE ${where.join(" AND ")} ORDER BY ${orderBy(sort)} LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		)) as any[];
		const total = await cached(`packages:total:${doctorId || "-"}`, 60, async () => ((await db().query(totalSql, { replacements: totalReplacements, type: QueryTypes.SELECT })) as any[])[0].n as number);

		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Health packages retrieved successfully",
			data: { items: page.map(cardOf), nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null, total },
		};
	}

	static async detail(userId: number, packageId: number): Promise<ApiResponse> {
		if (!Number.isInteger(packageId) || packageId <= 0) return fail(404, "Health package not found");
		const [row] = (await db().query(
			`SELECT p.id, p.title, p.price_kobo, p.cover_image_url, p.sold_count, p.description, d.doctor_id, d.display_name,
			        (SELECT u.id FROM health_package_purchases u WHERE u.package_id = p.id AND u.buyer_id = :userId AND u.status = 'paid' LIMIT 1) AS purchase_id
			   FROM doctor_health_packages p JOIN doctor_directory d ON d.doctor_id = p.doctor_id
			  WHERE p.id = :packageId AND p.is_active = true AND p.deleted_at IS NULL AND d.is_listed`,
			{ replacements: { packageId, userId }, type: QueryTypes.SELECT }
		)) as any[];
		if (!row) return fail(404, "Health package not found");
		return { status: true, code: 200, message: "Health package retrieved successfully", data: { ...cardOf(row), description: row.description, purchased: Boolean(row.purchase_id), purchaseId: row.purchase_id || null } };
	}

	// ------------------------------------------------------------------------------------------------------ buying

	static async purchase(userId: number, packageId: number, method: "wallet" | "card" | "bank_transfer"): Promise<ApiResponse> {
		if (!Number.isInteger(packageId) || packageId <= 0) return fail(404, "Health package not found");
		if (method !== "wallet") {
			try {
				DrugstorePaymentService.assertConfigured();
			} catch (error) {
				if (error instanceof PaymentUnavailableError) return fail(503, UNAVAILABLE_MESSAGE);
				throw error;
			}
		}
		const user = method === "wallet" ? null : await User.findByPk(userId);
		if (method !== "wallet" && !user?.email) return fail(400, "Add an email address to your account before paying by card or transfer.", { code: "EMAIL_REQUIRED" });

		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				const outcome = await db().transaction(async (t): Promise<ApiResponse | DrugstorePayment> => this.purchaseInTransaction(userId, packageId, method, t));
				if (outcome instanceof DrugstorePayment) {
					const authorizationUrl = DrugstorePaymentService.orderCheckoutLink(outcome, user!.email, method as "card" | "bank_transfer");
					const purchaseId = String((outcome.metadata as any)?.purchaseId);
					return {
						status: true,
						code: 200,
						message: "Payment started",
						data: { purchaseId, reference: outcome.reference, authorizationUrl, amountKobo: outcome.amountKobo, provider: PAGA_PROVIDER, method, expiresAt: outcome.expiresAt.toISOString() },
					};
				}
				return outcome;
			} catch (error: any) {
				// Two taps at once both tried to open the first purchase: the second reads the first's row on its next turn
				if (pgCode(error) === "23505") continue;
				throw error;
			}
		}
		return fail(409, "Please try again.", { code: "TRY_AGAIN" });
	}

	// Locks are taken in one order only: this person's wallet, then their purchase, and the package's sold_count last (a single quick UPDATE).
	// The package row itself is only READ here, never locked: a shared lock that later becomes an exclusive one deadlocks when many people buy at once.
	private static async purchaseInTransaction(userId: number, packageId: number, method: string, t: Transaction): Promise<ApiResponse | DrugstorePayment> {
		const [pkg] = (await db().query(
			`SELECT p.id, p.doctor_id, p.title, p.price_kobo FROM doctor_health_packages p JOIN doctor_directory d ON d.doctor_id = p.doctor_id AND d.is_listed
			  WHERE p.id = :packageId AND p.is_active = true AND p.deleted_at IS NULL`,
			{ replacements: { packageId }, type: QueryTypes.SELECT, transaction: t }
		)) as any[];
		if (!pkg) return fail(404, "Health package not found");
		const price = Number(pkg.price_kobo);
		if (!Number.isInteger(price) || price <= 0) return fail(409, "This package cannot be bought right now.", { code: "NOT_PURCHASABLE" });
		if (Number(pkg.doctor_id) === userId) return fail(400, "You cannot buy your own package.");

		const paidAlready = await HealthPackagePurchase.findOne({ where: { buyerId: userId, packageId, status: "paid" }, transaction: t });
		if (paidAlready) return fail(409, "You have already bought this package.", { code: "ALREADY_PURCHASED", purchaseId: paidAlready.id });

		// settle() locks payment -> purchase, so any open payment of this purchase is locked before the purchase itself is
		const waiting = await HealthPackagePurchase.findOne({ where: { buyerId: userId, packageId, status: "awaiting_payment" }, attributes: ["id"], transaction: t });
		if (waiting) {
			await db().query(`SELECT id FROM drugstore_payments WHERE purpose = 'health_package' AND status = 'pending' AND (metadata->>'purchaseId') = :purchaseId ORDER BY id FOR UPDATE`, {
				replacements: { purchaseId: waiting.id },
				transaction: t,
			});
		}
		let purchase = await HealthPackagePurchase.findOne({ where: { buyerId: userId, packageId, status: "awaiting_payment" }, transaction: t, lock: true });
		if (!purchase) {
			purchase = await HealthPackagePurchase.create({ code: newBookingCode(), packageId, buyerId: userId, doctorId: Number(pkg.doctor_id), title: pkg.title, amountKobo: price, status: "awaiting_payment" }, { transaction: t });
		} else if (purchase.amountKobo !== price || purchase.title !== pkg.title) {
			// The doctor changed the package since the patient first tapped Buy: a payment already open for the old price must not buy it
			await this.closeOpenPayments(purchase.id, t);
			await purchase.update({ amountKobo: price, title: pkg.title }, { transaction: t });
		}

		if (method === "wallet") return this.payWithWallet(userId, purchase, t);

		const [open] = (await db().query(
			`SELECT id FROM drugstore_payments WHERE purpose = 'health_package' AND status = 'pending' AND (metadata->>'purchaseId') = :purchaseId
			    AND metadata->>'paymentMethod' = :method AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
			{ replacements: { purchaseId: purchase.id, method }, type: QueryTypes.SELECT, transaction: t }
		)) as any[];
		if (open) {
			const existing = await DrugstorePayment.findByPk(open.id, { transaction: t });
			if (existing) return existing;
		}
		await this.closeOpenPayments(purchase.id, t);
		return DrugstorePayment.create(
			{
				reference: referenceFor("health_package"),
				purpose: "health_package",
				userId,
				orderId: null,
				provider: PAGA_PROVIDER,
				amountKobo: purchase.amountKobo,
				status: "pending",
				late: false,
				expiresAt: new Date(Date.now() + applicationConfig.payments!.pendingExpiryMinutes * 60_000),
				metadata: { type: "health_package", purchaseId: purchase.id, packageId, paymentMethod: method },
			},
			{ transaction: t }
		);
	}

	private static async payWithWallet(userId: number, purchase: HealthPackagePurchase, t: Transaction): Promise<ApiResponse> {
		const wallet = await DrugstorePaymentService.lockWallet(userId, t);
		if (wallet.balance < purchase.amountKobo) {
			return fail(402, "Your wallet balance is not enough for this package.", { code: "INSUFFICIENT_BALANCE", balanceKobo: wallet.balance, requiredKobo: purchase.amountKobo });
		}
		const reference = referenceFor("health_package");
		const payment = await DrugstorePayment.create(
			{
				reference,
				purpose: "health_package",
				userId,
				orderId: null,
				provider: "wallet",
				amountKobo: purchase.amountKobo,
				status: "success",
				appliedAs: "package_paid",
				late: false,
				expiresAt: new Date(),
				settledAt: new Date(),
				paidAmountKobo: purchase.amountKobo,
				settledBy: "wallet",
				metadata: { type: "health_package", purchaseId: purchase.id, packageId: purchase.packageId, paymentMethod: "wallet" },
			},
			{ transaction: t }
		);
		const newBalance = wallet.balance - purchase.amountKobo;
		await wallet.update({ balance: newBalance }, { transaction: t });
		await DrugstoreWalletTransaction.create(
			{ walletId: wallet.id, type: "debit", amount: purchase.amountKobo, balanceAfter: newBalance, reference, description: `Health package: ${purchase.title} (${purchase.code})`, orderId: null, kind: "health_package" },
			{ transaction: t }
		);
		await this.markPaid(purchase, payment, t);
		return {
			status: true,
			code: 200,
			message: "Payment successful",
			data: { purchaseId: purchase.id, code: purchase.code, status: "paid", amountKobo: purchase.amountKobo, method: "wallet", walletBalanceKobo: newBalance },
		};
	}

	private static async markPaid(purchase: HealthPackagePurchase, payment: DrugstorePayment, t: Transaction): Promise<void> {
		await purchase.update({ status: "paid", paymentId: payment.id, paidAt: new Date() }, { transaction: t });
		await db().query(`UPDATE doctor_health_packages SET sold_count = coalesce(sold_count, 0) + 1 WHERE id = :packageId`, { replacements: { packageId: purchase.packageId }, transaction: t });
	}

	static async closeOpenPayments(purchaseId: string, t: Transaction): Promise<void> {
		await db().query(`UPDATE drugstore_payments SET status = 'cancelled', updated_at = now() WHERE purpose = 'health_package' AND status = 'pending' AND (metadata->>'purchaseId') = :purchaseId`, {
			replacements: { purchaseId },
			transaction: t,
		});
	}

	/** Called by the app when the patient returns from the payment page. Paga is asked, nothing is trusted from the app. */
	static async confirm(userId: number, purchaseId: string): Promise<ApiResponse> {
		if (!/^[0-9a-f-]{36}$/i.test(purchaseId)) return fail(404, "Purchase not found");
		const purchase = await HealthPackagePurchase.findOne({ where: { id: purchaseId, buyerId: userId } });
		if (!purchase) return fail(404, "Purchase not found");
		if (purchase.status === "paid") return { status: true, code: 200, message: "Payment confirmed", data: { paid: true, status: "paid" } };

		// A patient who switched method may have paid the FIRST attempt: look at the recent ones, newest first
		const attempts = (await db().query(
			`SELECT id FROM drugstore_payments WHERE purpose = 'health_package' AND (metadata->>'purchaseId') = :purchaseId AND status IN ('pending','expired','cancelled') AND provider = 'paga' ORDER BY created_at DESC LIMIT 5`,
			{ replacements: { purchaseId }, type: QueryTypes.SELECT }
		)) as Array<{ id: string }>;
		if (!attempts.length) return { status: true, code: 200, message: "No payment is waiting for this purchase", data: { paid: false, status: purchase.status } };
		let paidReference: string | null = null;
		let paidKobo = 0;
		for (const attempt of attempts) {
			const payment = await DrugstorePayment.findByPk(attempt.id);
			if (!payment) continue;
			let check;
			try {
				check = await DrugstorePaymentService.check(payment);
			} catch (error) {
				if (error instanceof PaymentUnavailableError) return fail(503, UNAVAILABLE_MESSAGE);
				throw error;
			}
			if (check.state === "mismatch") return fail(409, "The amount paid does not match this package. Support has been told and will contact you.", { code: "AMOUNT_MISMATCH" });
			if (check.state === "paid") {
				paidReference = payment.reference;
				paidKobo = check.paidKobo;
				break;
			}
		}
		if (!paidReference) return { status: true, code: 200, message: "Your payment has not been confirmed yet. If you have paid, wait a moment and try again.", data: { paid: false, status: purchase.status } };
		await DrugstorePaymentService.settle(paidReference, { source: "confirm", paidKobo });
		const fresh = await HealthPackagePurchase.findByPk(purchaseId);
		return { status: true, code: 200, message: "Payment confirmed", data: { paid: fresh?.status === "paid", status: fresh?.status } };
	}

	/** Inside settle()'s transaction with the payment row locked: hands over the package, or returns the money to the wallet. */
	static async applyExternalPayment(payment: DrugstorePayment, options: { source: "confirm" | "webhook" | "sweeper"; paidKobo: number }, late: boolean, t: Transaction): Promise<SettleResult> {
		const purchaseId = String((payment.metadata as any)?.purchaseId || "");
		const purchase = /^[0-9a-f-]{36}$/i.test(purchaseId) ? await HealthPackagePurchase.findOne({ where: { id: purchaseId }, transaction: t, lock: true }) : null;
		if (!purchase) return DrugstorePaymentService.creditWallet(payment, options, true, t);
		if (purchase.paymentId === payment.id) {
			await payment.update({ status: "success", appliedAs: "package_paid", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source }, { transaction: t });
			return { outcome: "already", payment };
		}
		// Already bought another way, cancelled, or the price moved since this payment was opened: the money is not lost, it goes to the wallet
		if (purchase.status !== "awaiting_payment" || payment.amountKobo !== purchase.amountKobo) return DrugstorePaymentService.creditWallet(payment, options, true, t);
		await payment.update({ status: "success", appliedAs: "package_paid", late, settledAt: new Date(), paidAmountKobo: options.paidKobo, settledBy: options.source }, { transaction: t });
		await this.markPaid(purchase, payment, t);
		return { outcome: "package_paid", payment, purchaseId: purchase.id, late };
	}

	// ------------------------------------------------------------------------------------------------------ my packages

	static async listMine(userId: number, query: Record<string, any>): Promise<ApiResponse> {
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { userId, limit: limit + 1 };
		const where = ["u.buyer_id = :userId", "u.status = 'paid'"];
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, MINE_SORT);
			if (!values) return fail(400, "cursor is not valid for this list");
			where.push(keysetPredicate(MINE_SORT, values, replacements));
		}
		const rows = (await db().query(
			`SELECT u.id, u.code, u.status, u.package_id, u.doctor_id, u.title, u.amount_kobo, u.paid_at, u.paid_at::text AS paid_raw, p.attachment_url, d.display_name
			   FROM health_package_purchases u
			   LEFT JOIN doctor_health_packages p ON p.id = u.package_id
			   LEFT JOIN doctor_directory d ON d.doctor_id = u.doctor_id
			  WHERE ${where.join(" AND ")} ORDER BY ${orderBy(MINE_SORT)} LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		)) as any[];
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Purchases retrieved successfully",
			data: { items: page.map(purchaseOf), nextCursor: hasMore && last ? encodeCursor(MINE_SORT.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null },
		};
	}

	static async purchaseDetail(userId: number, purchaseId: string): Promise<ApiResponse> {
		if (!/^[0-9a-f-]{36}$/i.test(purchaseId)) return fail(404, "Purchase not found");
		const [row] = (await db().query(
			`SELECT u.id, u.code, u.status, u.package_id, u.doctor_id, u.title, u.amount_kobo, u.paid_at, p.attachment_url, d.display_name
			   FROM health_package_purchases u LEFT JOIN doctor_health_packages p ON p.id = u.package_id LEFT JOIN doctor_directory d ON d.doctor_id = u.doctor_id
			  WHERE u.id = :purchaseId AND u.buyer_id = :userId`,
			{ replacements: { purchaseId, userId }, type: QueryTypes.SELECT }
		)) as any[];
		if (!row) return fail(404, "Purchase not found");
		return { status: true, code: 200, message: "Purchase retrieved successfully", data: purchaseOf(row) };
	}
}
