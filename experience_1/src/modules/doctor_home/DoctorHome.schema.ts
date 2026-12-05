import Joi from "joi";

const thisYear = () => new Date().getUTCFullYear();
/** A calendar year, from 2020 (the product did not exist before) to next year */
export const YearQuerySchema = Joi.object({ year: Joi.number().integer().min(2020).max(thisYear() + 1).optional() }).unknown(false);
