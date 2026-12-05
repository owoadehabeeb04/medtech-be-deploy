import Joi from "joi";
import { countWords } from "./AppointmentPolicy";

const words = (max: number) =>
	Joi.string().allow("").max(1500).custom((value, helpers) => (countWords(value) > max ? helpers.error("string.maxWords", { max }) : value)).messages({ "string.maxWords": "must be at most {{#max}} words" });

export const QuoteSchema = Joi.object({
	doctorId: Joi.number().integer().positive().required(),
	startsAt: Joi.string().required(),
});

export const CreateBookingSchema = Joi.object({
	// null or missing = "no preference": a free consultant of that type is chosen
	doctorId: Joi.number().integer().positive().allow(null).optional(),
	consultationType: Joi.string().trim().lowercase().pattern(/^[a-z0-9-]{1,60}$/).required(),
	patientKind: Joi.string().valid("self", "dependent", "pet").required(),
	patientName: Joi.string().trim().min(2).max(80).required(),
	gender: Joi.string().valid("male", "female").required(),
	age: Joi.number().integer().min(0).max(120).required(),
	startsAt: Joi.string().required(),
	symptoms: Joi.array().items(Joi.string().trim().min(1).max(40)).max(8).unique().optional(),
	additionalInfo: words(120).optional(),
});

export const PaySchema = Joi.object({
	method: Joi.string().valid("wallet", "card", "bank_transfer").required(),
});

export const CANCEL_REASONS = ["scheduling_conflict", "feeling_better", "prefer_different_doctor", "personal_reasons", "other"] as const;
export const CancelSchema = Joi.object({
	reasonCode: Joi.string().valid(...CANCEL_REASONS).required(),
	note: Joi.string().trim().allow("").max(300).optional(),
});

export const RescheduleSchema = Joi.object({
	startsAt: Joi.string().required(),
});

export const DoctorDeclineSchema = Joi.object({
	reason: Joi.string().trim().allow("").max(300).optional(),
});

export const DoctorCancelSchema = Joi.object({
	reason: Joi.string().trim().min(3).max(300).required(),
});
