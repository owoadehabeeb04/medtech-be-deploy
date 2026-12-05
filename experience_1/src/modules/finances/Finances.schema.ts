import Joi from "joi";

const amountKobo = Joi.number().integer().positive().max(100_000_000_000);
const bankId = Joi.string().trim().min(8).max(80).required();
const accountNumber = Joi.string().trim().pattern(/^\d{10}$/).required().messages({ "string.pattern.base": "Account numbers have 10 digits" });

export const QuoteWithdrawalSchema = Joi.object({ amountKobo: amountKobo.required(), bankId, accountNumber });
export const WithdrawSchema = Joi.object({ amountKobo: amountKobo.required(), bankId, accountNumber, acceptedTotalKobo: amountKobo.optional() });
export const PageQuerySchema = Joi.object({ q: Joi.string().trim().allow("").max(60).optional(), cursor: Joi.string().max(400).optional(), limit: Joi.number().integer().min(1).max(50).optional() }).unknown(false);
export const BankQuerySchema = Joi.object({ q: Joi.string().trim().allow("").max(60).optional() }).unknown(false);
