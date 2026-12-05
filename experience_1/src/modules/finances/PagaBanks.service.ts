import * as crypto from "crypto";
import { PagaError } from "@medtech/utils";
import { applicationConfig } from "../../config";
import { getPagaBusinessClient, isPagaBusinessConfigured, PagaNotConfiguredError } from "../../service/Payments/PagaClients";
import { FinanceError } from "./FinanceError";

export interface Bank {
	/** Paga's bank id. The app does not interpret it: it sends back what it was given. */
	id: string;
	name: string;
}

const UNAVAILABLE = "Withdrawals are temporarily unavailable. Please try again shortly.";

let cache: { banks: Bank[]; fetchedAt: number } | null = null;
let inFlight: Promise<Bank[]> | null = null;

const fetchBanks = async (): Promise<Bank[]> => {
	const result = await getPagaBusinessClient().getBanks("BL-" + crypto.randomUUID().replace(/-/g, ""));
	if (result.responseCode !== 0) throw new PagaError("Paga could not return the bank list (code " + result.responseCode + ")", { kind: "api", code: result.responseCode });
	const banks = result.banks
		.filter((bank) => bank.uuid && bank.name)
		.map((bank) => ({ id: bank.uuid, name: bank.name }))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (banks.length === 0) throw new PagaError("Paga returned an empty bank list", { kind: "invalid_response" });
	cache = { banks, fetchedAt: Date.now() };
	return banks;
};

const translate = (error: unknown): FinanceError => {
	if (error instanceof FinanceError) return error;
	if (error instanceof PagaNotConfiguredError) {
		console.error("[Banks]", error.message);
		return new FinanceError(503, UNAVAILABLE, "UNAVAILABLE");
	}
	console.error("[Banks] Paga call failed:", (error as Error)?.message);
	return new FinanceError(503, UNAVAILABLE, "UNAVAILABLE");
};

export class PagaBanksService {
	/** The bank list, cached. One refresh at a time however many requests arrive together; if Paga is down the last good list is still served. */
	static async list(): Promise<Bank[]> {
		if (!isPagaBusinessConfigured()) throw translate(new PagaNotConfiguredError(["PAGA_BUSINESS_PRINCIPAL", "PAGA_BUSINESS_CREDENTIALS"]));
		const fresh = cache && Date.now() - cache.fetchedAt < applicationConfig.paga!.bankListCacheMs;
		if (fresh) return cache!.banks;
		if (!inFlight) inFlight = fetchBanks().finally(() => { inFlight = null; });
		try {
			return await inFlight;
		} catch (error) {
			if (cache) {
				console.warn("[Banks] refresh failed; serving the cached list");
				return cache.banks;
			}
			throw translate(error);
		}
	}

	static async search(query?: string): Promise<Bank[]> {
		const banks = await this.list();
		const needle = (query || "").trim().toLowerCase();
		return needle ? banks.filter((bank) => bank.name.toLowerCase().includes(needle)) : banks;
	}

	static async find(bankId: string): Promise<Bank | null> {
		return (await this.list()).find((bank) => bank.id === bankId) || null;
	}

	/** Only for tests: forget the cached list. */
	static resetCache(): void {
		cache = null;
		inFlight = null;
	}
}
