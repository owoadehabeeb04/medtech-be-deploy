import { PagaConfig, resolveUrls, DEFAULT_TIMEOUT_MS } from "./config";
import { PagaError } from "./errors";
import { pagaHash } from "./hash";
import { koboToNairaNumber, koboToNairaString, safeNairaToKobo } from "./money";
import { fetchTransport } from "./transport";

/**
 * Collect API: status, banks, history and refunds (formulas verified in the docs).
 * Direct Debit mandate operations (create, charge, charge status, mandate status, disable) follow the docs at
 * developer-docs.paga.com/docs/direct-debit-api. Every step there is asynchronous: callbacks are the primary signal,
 * the status calls are the backup.
 */
/** Paga's request date-times carry no zone suffix or milliseconds: 2030-11-25T00:00:00 (the value is UTC). */
export const toPagaDateTime = (value: string): string => String(value).replace(/\.\d+/, "").replace(/Z$/i, "");

export class PagaCollectClient {
  constructor(private readonly config: PagaConfig) {}

  private async call(path: string, body: { [key: string]: unknown }, hashParts: Array<string | number | null | undefined>) {
    const transport = this.config.transport || fetchTransport;
    // UNCONFIRMED: Basic auth content is not stated; publicKey:secretKey is the standard form.
    const credentials = Buffer.from(this.config.publicKey + ":" + this.config.secretKey, "utf8").toString("base64");

    const response = await transport({
      method: "POST",
      url: resolveUrls(this.config).collect + path,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: "Basic " + credentials,
        hash: pagaHash(hashParts, this.config.hashKey),
      },
      body,
      timeoutMs: this.config.timeoutMs || DEFAULT_TIMEOUT_MS,
    });

    if (response.status >= 500) {
      throw new PagaError("Paga Collect API error (" + response.status + ")", { kind: "network", httpStatus: response.status, outcomeUnknown: true });
    }
    // 401/403 is a definite refusal (typically the server's IP is not whitelisted for the Collect channel)
    if (response.status === 401 || response.status === 403) {
      const reason = response.body && typeof response.body === "object" ? String((response.body as any).error || (response.body as any).statusMessage || (response.body as any).message || "") : "";
      throw new PagaError("Paga refused the request (" + response.status + "): " + (reason || "unauthorised"), { kind: "api", httpStatus: response.status, outcomeUnknown: false });
    }
    if (!response.body || typeof response.body !== "object") {
      throw new PagaError("Unreadable response from Paga", { kind: "invalid_response", httpStatus: response.status, outcomeUnknown: true });
    }
    // The docs show some responses nested under `data`
    return response.body.data && typeof response.body.data === "object" && response.body.statusCode === undefined
      ? { ...response.body.data, ...response.body }
      : response.body;
  }

  /** Status of a payment request by our reference (also reports refundStatus). */
  async status(referenceNumber: string) {
    const body = await this.call("/status", { referenceNumber }, [referenceNumber]);
    return {
      statusCode: Number(body.statusCode),
      statusMessage: body.statusMessage as string,
      requestAmountKobo: safeNairaToKobo(body.requestAmount),
      totalPaymentAmountKobo: safeNairaToKobo(body.totalPaymentAmount),
      refundStatus: (body.refundStatus as string) || null,
    };
  }

  async banks(referenceNumber: string) {
    const body = await this.call("/banks", { referenceNumber }, [referenceNumber]);
    return {
      statusCode: Number(body.statusCode),
      banks: (Array.isArray(body.banks) ? body.banks : []).map((bank: any) => ({
        uuid: bank.uuid as string,
        name: bank.name as string,
        sortCode: (bank.sortCode as string) || null,
      })),
    };
  }

  /** Collections history for reconciliation (range limit unclear in the docs: 1 or 3 months). */
  async history(input: { referenceNumber?: string; startDateTimeUTC: string; endDateTimeUTC?: string }) {
    const body = await this.call(
      "/history",
      { referenceNumber: input.referenceNumber, startDateTimeUTC: input.startDateTimeUTC, endDateTimeUTC: input.endDateTimeUTC },
      [input.referenceNumber]
    );
    return {
      statusCode: Number(body.statusCode),
      itemCount: Number(body.itemCount || 0),
      items: (Array.isArray(body.items) ? body.items : []).map((item: any) => ({
        referenceNumber: item.referenceNumber as string,
        operation: item.operation as string,
        action: item.action as string,
        status: item.status as string,
        amountKobo: safeNairaToKobo(item.amount),
      })),
    };
  }

  /**
   * Full or partial refund. `referenceNumber` is documented as the idempotency key, so a retry with
   * the same value never refunds twice.
   */
  async refund(input: { referenceNumber: string; paymentRequestReference: string; refundAmountKobo: number; reason?: string }) {
    const body = await this.call(
      "/refund/v2",
      {
        referenceNumber: input.referenceNumber,
        paymentRequestReference: input.paymentRequestReference,
        refundAmount: koboToNairaNumber(input.refundAmountKobo),
        currency: "NGN",
        reason: input.reason,
      },
      [input.referenceNumber, koboToNairaString(input.refundAmountKobo)]
    );
    return {
      statusCode: Number(body.statusCode),
      statusMessage: body.statusMessage as string,
      refundAmountKobo: safeNairaToKobo(body.refundAmount),
      refundDestination: (body.refundDestination as string) || null,
    };
  }

  // ───────────── Direct Debit ─────────────

  /**
   * Create a Direct Debit mandate (POST /paymentRequest, paymentMethods ["DIRECT_DEBIT"]).
   * Hash = referenceNumber + amount + currency + payer.phoneNumber + payer.email + hashKey (email "" when absent).
   * UNCONFIRMED: how `amount` is written inside the hash (docs' samples disagree); like the Business API it is hashed as a plain number.
   * `amountKobo` is the per-charge ceiling and cannot be raised later.
   */
  async createDirectDebitMandate(input: {
    referenceNumber: string;
    accountReference: string;
    amountKobo: number;
    payer: { name: string; phoneNumber: string; email: string; address: string; bankId: string; bankAccountNumber: string };
    payeeName: string;
    callBackUrl: string;
    expiryDateTimeUTC: string;
  }) {
    const amount = koboToNairaNumber(input.amountKobo);
    const body = await this.call(
      "/paymentRequest",
      {
        referenceNumber: input.referenceNumber,
        accountReference: input.accountReference,
        amount,
        currency: "NGN",
        payer: {
          name: input.payer.name,
          phoneNumber: input.payer.phoneNumber,
          email: input.payer.email,
          address: input.payer.address,
          bankId: input.payer.bankId,
          bankAccountNumber: input.payer.bankAccountNumber,
        },
        payee: { name: input.payeeName },
        payerCollectionFeeShare: 0,
        payeeCollectionFeeShare: 1,
        callBackUrl: input.callBackUrl,
        paymentMethods: ["DIRECT_DEBIT"],
        isSingleUse: false,
        isAllowPartialPayments: true,
        expiryDateTimeUTC: toPagaDateTime(input.expiryDateTimeUTC),
      },
      [input.referenceNumber, amount, "NGN", input.payer.phoneNumber, input.payer.email || ""]
    );
    const method = (Array.isArray(body.paymentMethods) ? body.paymentMethods : []).find((m: any) => m && m.name === "DIRECT_DEBIT") || (Array.isArray(body.paymentMethods) ? body.paymentMethods[0] : null);
    const properties = (method && method.properties) || {};
    return {
      statusCode: String(body.statusCode),
      statusMessage: (body.statusMessage as string) || "",
      activation: {
        amountKobo: safeNairaToKobo(String(properties.activationAmount || "").replace(/[^0-9.]/g, "")),
        accountNumber: (properties.activationAccountNumber as string) || null,
        bankName: (properties.activationBankName as string) || null,
      },
      expiryDateTimeUTC: (body.expiryDateTimeUTC as string) || null,
    };
  }

  /**
   * Status of a payment request / mandate (POST /status). The mandate state is in data.additionalData.mandate[].ProcessStatusId
   * (PENDING, VERIFIED, APPROVED, REJECTED); the top-level statusCode only says the status call worked.
   */
  async mandateStatus(referenceNumber: string) {
    const body = await this.call("/status", { referenceNumber }, [referenceNumber]);
    const data = body.data && typeof body.data === "object" ? body.data : body;
    const additional = data.additionalData || body.additionalData || {};
    const mandates: any[] = Array.isArray(additional.mandate) ? additional.mandate : [];
    const latest = mandates.length ? mandates[mandates.length - 1] : null;
    return {
      statusCode: String(body.statusCode),
      mandateState: latest && latest.ProcessStatusId ? (String(latest.ProcessStatusId).toUpperCase() as string) : null,
      accountReference: latest && latest.AccountReference ? (latest.AccountReference as string) : null,
    };
  }

  /**
   * Charge an approved mandate (POST /chargeDebitMandate). Hash = referenceNumber + amount + accountReference + hashKey.
   * statusCode "0" means ACCEPTED, not collected: fulfil only when the Charge_Complete callback (or chargeStatus) confirms.
   * `referenceNumber` must be unique per charge.
   */
  async chargeDebitMandate(input: { referenceNumber: string; accountReference: string; amountKobo: number }) {
    const amount = koboToNairaNumber(input.amountKobo);
    const body = await this.call(
      "/chargeDebitMandate",
      { referenceNumber: input.referenceNumber, amount, accountReference: input.accountReference },
      [input.referenceNumber, amount, input.accountReference]
    );
    return { statusCode: String(body.statusCode), statusMessage: (body.statusMessage as string) || "" };
  }

  /**
   * Result of one charge (POST /getChargeMandateStatus; hash = referenceNumber + hashKey).
   * state: "success" (0), "pending" (1), "failed" (-1: wrong details, expired mandate or limit exceeded), "unknown" (-4 or anything else).
   */
  async chargeStatus(referenceNumber: string) {
    const body = await this.call("/getChargeMandateStatus", { referenceNumber }, [referenceNumber]);
    const data = body.data && typeof body.data === "object" ? body.data : {};
    const raw = data.statusCode !== undefined ? String(data.statusCode) : String(body.statusCode);
    const state: "success" | "pending" | "failed" | "unknown" = raw === "0" ? "success" : raw === "1" ? "pending" : raw === "-1" ? "failed" : "unknown";
    const amountRaw = data.Amount !== undefined ? data.Amount : data.amount;
    return {
      state,
      rawCode: raw,
      amountKobo: amountRaw === undefined || amountRaw === null ? null : safeNairaToKobo(String(amountRaw)),
    };
  }

  /** Stop a mandate (POST /disableMandate; hash = referenceNumber + accountReference + hashKey). It can never be charged again. */
  async disableMandate(input: { referenceNumber: string; accountReference: string }) {
    const body = await this.call("/disableMandate", { referenceNumber: input.referenceNumber, accountReference: input.accountReference }, [input.referenceNumber, input.accountReference]);
    return { statusCode: String(body.statusCode), statusMessage: (body.statusMessage as string) || "" };
  }
}
