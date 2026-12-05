import { DoctorNotificationsService } from "../notifications/DoctorNotifications.service";
import * as crypto from "crypto";
import { QueryTypes, Transaction } from "sequelize";
import { applicationConfig } from "../../config";
import { ApiResponse } from "../../utils/common.dto";
import SendEmail from "../../utils/SendEmail";
import { getPagaBusinessClient, PagaNotConfiguredError } from "../../service/Payments/PagaClients";
import { DoctorWithdrawal } from "./DoctorWithdrawal.model";
import { alertOps } from "./FinanceAlerts";
import { FinanceError } from "./FinanceError";
import { PagaBanksService } from "./PagaBanks.service";
import { namesMatch } from "./nameMatch";

export const PAYOUT_WEBHOOK_PATH = "/api/v1/main/payments/paga/payout-webhook";
export const WITHDRAWAL_PREFIX = "EXP-WD-";

const db = () => DoctorWithdrawal.sequelize!;
const naira = (kobo: number) => "₦" + (kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: kobo % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 });
const UNAVAILABLE = "Withdrawals are temporarily unavailable. Please try again shortly.";
const pgCode = (error: any): string | undefined => error?.parent?.code || error?.original?.code || error?.code;

export interface WithdrawalInput {
	amountKobo: number;
	bankId: string;
	accountNumber: string;
}

export interface WithdrawalQuote {
	amountKobo: number;
	feeKobo: number;
	vatKobo: number;
	totalKobo: number;
	bank: { id: string; name: string };
	accountNumber: string;
	accountName: string;
	availableKobo: number;
	sufficient: boolean;
}

export type PayoutState = "success" | "pending" | "failed";

export const serializeWithdrawal = (w: DoctorWithdrawal) => ({
	id: w.id,
	reference: w.reference,
	transactionId: w.reference,
	status: w.status,
	amountKobo: Number(w.amountKobo),
	feeKobo: w.feeKobo + w.vatKobo,
	totalKobo: Number(w.totalKobo),
	beneficiaryName: w.accountName,
	bankName: w.bankName,
	accountNumber: w.accountNumber,
	createdAt: w.createdAt,
	settledAt: w.settledAt,
	failureReason: w.status === "failed" ? "The payout could not be completed. The money was returned to your wallet." : null,
});

export class DoctorWithdrawalService {
	static newReference(): string {
		return WITHDRAWAL_PREFIX + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
	}

	static async availableKobo(doctorId: number, transaction?: Transaction): Promise<number> {
		const [row]: any[] = await db().query(`SELECT available_kobo FROM doctor_wallets WHERE doctor_id = :doctorId`, { replacements: { doctorId }, type: QueryTypes.SELECT, transaction });
		return row ? Number(row.available_kobo) : 0;
	}

	private static async doctorName(doctorId: number): Promise<string> {
		const [row]: any[] = await db().query(`SELECT first_name, last_name FROM users WHERE id = :doctorId`, { replacements: { doctorId }, type: QueryTypes.SELECT });
		return row ? `${row.first_name || ""} ${row.last_name || ""}`.trim() : "";
	}

	/** Check the input, look the account up with Paga, and say what the withdrawal would cost. Moves no money. */
	static async quote(doctorId: number, input: WithdrawalInput): Promise<WithdrawalQuote> {
		if (!Number.isInteger(input.amountKobo) || input.amountKobo <= 0) throw new FinanceError(400, "Enter an amount greater than zero.", "INVALID_AMOUNT");
		if (!/^\d{10}$/.test(input.accountNumber)) throw new FinanceError(400, "Account numbers have 10 digits.", "INVALID_ACCOUNT_NUMBER");

		const bank = await PagaBanksService.find(input.bankId);
		if (!bank) throw new FinanceError(400, "Unknown bank. Please choose a bank from the list.", "UNKNOWN_BANK");

		let check;
		try {
			check = await getPagaBusinessClient().validateDepositToBank({
				referenceNumber: "EXP-WQ-" + crypto.randomUUID().replace(/-/g, "").slice(0, 20),
				amountKobo: input.amountKobo,
				destinationBankUUID: bank.id,
				destinationBankAccountNumber: input.accountNumber,
			});
		} catch (error) {
			if (!(error instanceof PagaNotConfiguredError)) console.error("[Withdrawal] name lookup failed:", (error as Error).message);
			throw new FinanceError(503, UNAVAILABLE, "UNAVAILABLE");
		}

		if (check.outcome === "invalid_account") throw new FinanceError(400, "We couldn't find that account. Check the account number and the bank.", "INVALID_ACCOUNT");
		if (check.outcome !== "success" || !check.accountHolderName || check.feeKobo === null) {
			console.error("[Withdrawal] unusable name-check answer from Paga, code", check.responseCode);
			throw new FinanceError(503, UNAVAILABLE, "UNAVAILABLE");
		}

		if (applicationConfig.finance?.requireNameMatch !== false) {
			const own = await this.doctorName(doctorId);
			if (!namesMatch(own, check.accountHolderName)) {
				throw new FinanceError(400, "The name on this bank account does not match your name on QuickMedic. Withdrawals can only go to an account in your own name.", "NAME_MISMATCH");
			}
		}

		const feeKobo = check.feeKobo;
		const vatKobo = check.vatKobo ?? 0;
		const totalKobo = input.amountKobo + feeKobo + vatKobo;
		const availableKobo = await this.availableKobo(doctorId);
		return { amountKobo: input.amountKobo, feeKobo, vatKobo, totalKobo, bank, accountNumber: input.accountNumber, accountName: check.accountHolderName, availableKobo, sufficient: availableKobo >= totalKobo };
	}

	static describeQuote(quote: WithdrawalQuote) {
		return {
			amountKobo: quote.amountKobo,
			feeKobo: quote.feeKobo + quote.vatKobo,
			totalKobo: quote.totalKobo,
			availableKobo: quote.availableKobo,
			sufficient: quote.sufficient,
			bank: quote.bank,
			accountNumber: quote.accountNumber,
			beneficiaryName: quote.accountName,
		};
	}

	/**
	 * Withdraw. Reserve first (wallet debited and the withdrawal written in ONE transaction, so nothing can be spent twice), then ask Paga.
	 * The bank receives exactly the amount; the wallet pays the amount plus Paga's fee and VAT.
	 */
	static async withdraw(doctorId: number, input: WithdrawalInput & { acceptedTotalKobo?: number }): Promise<ApiResponse> {
		const quote = await this.quote(doctorId, input);
		if (input.acceptedTotalKobo !== undefined && input.acceptedTotalKobo !== quote.totalKobo) {
			throw new FinanceError(409, `The withdrawal cost has changed. The new total is ${naira(quote.totalKobo)}. Please confirm again.`, "COST_CHANGED", { totalKobo: quote.totalKobo, feeKobo: quote.feeKobo + quote.vatKobo });
		}

		const reference = this.newReference();
		let withdrawal: DoctorWithdrawal;
		try {
			withdrawal = await db().transaction(async (t) => {
				// The wallet row is the lock: concurrent withdrawals line up here, so the balance check below cannot race
				await db().query(`INSERT INTO doctor_wallets (id, doctor_id, available_kobo, created_at, updated_at) VALUES (gen_random_uuid(), :doctorId, 0, now(), now()) ON CONFLICT (doctor_id) DO NOTHING`, { replacements: { doctorId }, transaction: t });
				const [wallet]: any[] = await db().query(`SELECT available_kobo FROM doctor_wallets WHERE doctor_id = :doctorId FOR UPDATE`, { replacements: { doctorId }, type: QueryTypes.SELECT, transaction: t });
				const balance = Number(wallet.available_kobo);
				if (balance < quote.totalKobo) {
					throw new FinanceError(400, `Insufficient balance. This withdrawal and its fee come to ${naira(quote.totalKobo)}; you have ${naira(balance)} available.`, "INSUFFICIENT_BALANCE", { availableKobo: balance, totalKobo: quote.totalKobo });
				}

				const created = await DoctorWithdrawal.create(
					{
						reference,
						doctorId,
						amountKobo: quote.amountKobo,
						feeKobo: quote.feeKobo,
						vatKobo: quote.vatKobo,
						totalKobo: quote.totalKobo,
						bankUuid: quote.bank.id,
						bankName: quote.bank.name,
						accountNumber: quote.accountNumber,
						accountName: quote.accountName,
						status: "pending",
					},
					{ transaction: t }
				);

				let running = balance - quote.amountKobo;
				await this.ledger(doctorId, "withdrawal", quote.amountKobo, running, `wd:${created.id}`, created.id, `Withdrawal to ${quote.accountNumber}`, t);
				const fees = quote.feeKobo + quote.vatKobo;
				if (fees > 0) {
					running -= fees;
					await this.ledger(doctorId, "withdrawal_fee", fees, running, `wd-fee:${created.id}`, created.id, "Withdrawal fee", t);
				}
				await db().query(`UPDATE doctor_wallets SET available_kobo = :running, updated_at = now() WHERE doctor_id = :doctorId`, { replacements: { running, doctorId }, transaction: t });
				return created;
			});
		} catch (error: any) {
			if (pgCode(error) === "23505" || error?.name === "SequelizeUniqueConstraintError") {
				throw new FinanceError(409, "You already have a withdrawal being processed. Please wait for it to finish before starting another.", "WITHDRAWAL_IN_PROGRESS");
			}
			throw error;
		}

		const state = await this.submit(withdrawal);
		const fresh = (await DoctorWithdrawal.findByPk(withdrawal.id))!;
		const message = state === "success" ? `${naira(quote.amountKobo)} withdrawal completed successfully.` : state === "failed" ? "The withdrawal could not be completed. Your wallet has not been charged." : `${naira(quote.amountKobo)} withdrawal has been queued for processing.`;
		return { status: true, code: state === "success" ? 200 : 202, message, data: { ...serializeWithdrawal(fresh), availableKobo: await this.availableKobo(doctorId) } };
	}

	private static async ledger(doctorId: number, kind: string, amountKobo: number, balanceAfterKobo: number, reference: string, withdrawalId: string, description: string, t: Transaction, type: "credit" | "debit" = "debit") {
		await db().query(
			`INSERT INTO doctor_wallet_transactions (doctor_id, type, kind, amount_kobo, balance_after_kobo, reference, withdrawal_id, description, created_at)
			 VALUES (:doctorId, :type, :kind, :amountKobo, :balanceAfterKobo, :reference, :withdrawalId, :description, now())`,
			{ replacements: { doctorId, type, kind, amountKobo, balanceAfterKobo, reference, withdrawalId, description }, transaction: t }
		);
	}

	/**
	 * Send a reserved payout to Paga. A timeout or server error never refunds: the money may have moved, so it stays pending and the sweeper
	 * asks Paga. Only a clear refusal puts the money back.
	 */
	static async submit(withdrawal: DoctorWithdrawal): Promise<PayoutState> {
		// Written BEFORE the call: if we crash mid-call we know it may have gone through, and ask Paga instead of sending again
		await DoctorWithdrawal.update({ submitStartedAt: new Date() }, { where: { id: withdrawal.id, status: "pending" } });

		let result;
		try {
			result = await getPagaBusinessClient().depositToBank({
				referenceNumber: withdrawal.reference,
				amountKobo: Number(withdrawal.amountKobo),
				destinationBankUUID: withdrawal.bankUuid,
				destinationBankAccountNumber: withdrawal.accountNumber,
				recipientName: withdrawal.accountName,
				remarks: "QuickMedic withdrawal",
				statusCallbackUrl: applicationConfig.payments!.publicBaseUrl + PAYOUT_WEBHOOK_PATH,
			});
		} catch (error) {
			console.error(`[Withdrawal] ${withdrawal.reference}: outcome unknown (${(error as Error).message}); will check with Paga`);
			return "pending";
		}

		switch (result.outcome) {
			case "success":
				await this.markSuccess(withdrawal.reference, { transactionId: result.transactionId, sessionId: result.sessionId, feeKobo: result.feeKobo, vatKobo: result.vatKobo });
				return "success";
			case "pending":
				await this.mergeDetails(withdrawal.id, { transactionId: result.transactionId, sessionId: result.sessionId });
				return "pending";
			case "duplicate_reference":
				return this.resolve(withdrawal);
			case "invalid_account":
				await this.failAndRefund(withdrawal.reference, `Paga rejected the bank account (code ${result.responseCode})`);
				throw new FinanceError(400, "Your bank account was rejected. Please check the details. Your wallet has not been charged.", "INVALID_ACCOUNT");
			case "insufficient_balance":
				await this.failAndRefund(withdrawal.reference, "Payout balance too low (code 139)");
				await alertOps("paga-balance-139", "Paga balance too low for payouts", `A payout was refused for insufficient Paga balance (reference ${withdrawal.reference}, ${naira(Number(withdrawal.amountKobo))}). Top up the Paga business account.`);
				throw new FinanceError(503, "Withdrawals are temporarily unavailable. Your wallet has not been charged. Please try again later.", "UNAVAILABLE");
			default:
				// A code we do not recognise is not proof of failure: keep it pending for a status check
				await this.mergeDetails(withdrawal.id, { lastResponseCode: result.responseCode, needsReview: true });
				await alertOps(`wd-code-${withdrawal.reference}`, "Unrecognised payout response", `Paga answered code ${result.responseCode} for ${withdrawal.reference}. It stays pending until checked.`);
				return "pending";
		}
	}

	/**
	 * Ask Paga what happened to a payout and apply it. Refunds only on a clear failure.
	 * UNCONFIRMED: the exact transactionStatus wording is not documented, so any other wording leaves the payout pending (never a refund by guess).
	 */
	static async resolve(withdrawal: DoctorWithdrawal): Promise<PayoutState> {
		const status = await getPagaBusinessClient().getOperationStatus(withdrawal.reference);
		const text = String(status.transactionStatus || "").toLowerCase();
		const failed = /fail|declin|revers|reject|cancel/.test(text);
		const succeeded = !failed && /succe|complet|paid|settled/.test(text);

		if (status.outcome === "success" && succeeded) {
			await this.markSuccess(withdrawal.reference, { transactionId: status.transactionId });
			return "success";
		}
		if (failed) {
			await this.failAndRefund(withdrawal.reference, `Paga reports the payout as ${text}`, true);
			return "failed";
		}
		return "pending";
	}

	private static async mergeDetails(id: string, extra: Record<string, unknown>) {
		const row = await DoctorWithdrawal.findByPk(id);
		if (row) await row.update({ details: { ...(row.details || {}), ...extra } });
	}

	static async markSuccess(reference: string, paid: { transactionId?: string | null; sessionId?: string | null; feeKobo?: number | null; vatKobo?: number | null }): Promise<void> {
		const completed = await db().transaction(async (t) => {
			const row = await DoctorWithdrawal.findOne({ where: { reference }, transaction: t, lock: true });
			if (!row) return null;
			if (row.status === "failed") {
				// We returned the money but the bank was paid after all: needs a person, never auto-fixed
				void alertOps(`wd-paid-after-refund-${reference}`, "Payout succeeded after the wallet was refunded", `Withdrawal ${reference} was refunded but Paga now reports it paid. The doctor has been paid twice; review it.`);
				await row.update({ details: { ...(row.details || {}), paidAfterRefund: true, transactionId: paid.transactionId || null } }, { transaction: t });
				return null;
			}
			if (row.status === "success") return null;

			const quotedFee = row.feeKobo + row.vatKobo;
			const paidFee = (paid.feeKobo ?? 0) + (paid.vatKobo ?? 0);
			await row.update(
				{
					status: "success",
					settledAt: new Date(),
					pagaTransactionId: paid.transactionId || (row.details as any)?.transactionId || null,
					pagaSessionId: paid.sessionId || (row.details as any)?.sessionId || null,
					details: { ...(row.details || {}), paidFeeKobo: paid.feeKobo ?? null, paidVatKobo: paid.vatKobo ?? null, feeDifferenceKobo: paid.feeKobo === undefined || paid.feeKobo === null ? null : paidFee - quotedFee },
				},
				{ transaction: t }
			);
			return row;
		});

		if (completed) {
			void DoctorNotificationsService.createQuietly({ doctorId: completed.doctorId, type: "withdrawal_success", title: DoctorNotificationsService.withdrawalText("success", Number(completed.amountKobo), Number(completed.totalKobo), completed.bankName), dedupeKey: `wd:${completed.id}:success`, data: { withdrawalId: completed.id } });
			void this.email(completed.doctorId, "Withdrawal completed", "Your withdrawal is on its way", `${naira(Number(completed.amountKobo))} has been sent to your bank account.`, [
				{ label: "Amount", value: naira(Number(completed.amountKobo)) },
				{ label: "To", value: `${completed.bankName} ${completed.accountNumber}` },
				{ label: "Reference", value: completed.reference },
			]);
		}
	}

	/** Put the money back and mark the withdrawal failed, once. A success is never undone here. */
	static async failAndRefund(reference: string, failureReason: string, notifyDoctor = false): Promise<void> {
		const head = await DoctorWithdrawal.findOne({ where: { reference } });
		if (!head || head.status !== "pending") return;

		const refunded = await db().transaction(async (t) => {
			// Same order as a new withdrawal: wallet row first, then the withdrawal row (the other way round could deadlock)
			const [wallet]: any[] = await db().query(`SELECT available_kobo FROM doctor_wallets WHERE doctor_id = :doctorId FOR UPDATE`, { replacements: { doctorId: head.doctorId }, type: QueryTypes.SELECT, transaction: t });
			const row = await DoctorWithdrawal.findOne({ where: { id: head.id }, transaction: t, lock: true });
			if (!row || row.status !== "pending" || row.walletRefunded) return null;

			const total = Number(row.totalKobo);
			const balanceAfter = Number(wallet?.available_kobo ?? 0) + total;
			await db().query(`UPDATE doctor_wallets SET available_kobo = :balanceAfter, updated_at = now() WHERE doctor_id = :doctorId`, { replacements: { balanceAfter, doctorId: row.doctorId }, transaction: t });
			await this.ledger(row.doctorId, "withdrawal_refund", total, balanceAfter, `wd-refund:${row.id}`, row.id, "Withdrawal returned to your wallet", t, "credit");
			await row.update({ status: "failed", walletRefunded: true, failureReason, settledAt: new Date() }, { transaction: t });
			return row;
		});

		if (refunded && notifyDoctor) {
			void DoctorNotificationsService.createQuietly({ doctorId: refunded.doctorId, type: "withdrawal_failed", title: DoctorNotificationsService.withdrawalText("failed", Number(refunded.amountKobo), Number(refunded.totalKobo), refunded.bankName), dedupeKey: `wd:${refunded.id}:failed`, data: { withdrawalId: refunded.id } });
			void this.email(refunded.doctorId, "Withdrawal failed", "Your withdrawal could not be completed", `${naira(Number(refunded.totalKobo))} has been returned to your wallet.`, [
				{ label: "Amount", value: naira(Number(refunded.amountKobo)) },
				{ label: "Returned to wallet", value: naira(Number(refunded.totalKobo)) },
				{ label: "Reference", value: refunded.reference },
			]);
		}
	}

	/** Best-effort email after the money has moved. A failure here is logged and never changes the outcome. */
	private static async email(doctorId: number, subject: string, title: string, intro: string, rows: Array<{ label: string; value: string }>): Promise<void> {
		try {
			const [user]: any[] = await db().query(`SELECT email, first_name FROM users WHERE id = :doctorId`, { replacements: { doctorId }, type: QueryTypes.SELECT });
			if (!user?.email) return;
			await new SendEmail().send(user.email, subject, "appointment-notice", { title, intro, rows, recipientName: user.first_name || "there", currentYear: new Date().getFullYear().toString() });
		} catch (error) {
			console.error("[Withdrawal] could not send the email:", (error as Error).message);
		}
	}
}
