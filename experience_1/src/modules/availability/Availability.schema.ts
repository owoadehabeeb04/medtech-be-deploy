import Joi from "joi";

export const ReplaceWeeklySchema = Joi.object({
	days: Joi.array()
		.items(
			Joi.object({
				weekday: Joi.number().integer().min(0).max(6).required(),
				ranges: Joi.array()
					.items(Joi.object({ start: Joi.string().required(), end: Joi.string().required() }))
					.max(4)
					.required(),
			})
		)
		.max(7)
		.required(),
});

export const PutOverrideSchema = Joi.object({
	closed: Joi.boolean().optional(),
	slots: Joi.array().items(Joi.string()).max(24).optional(),
}).or("closed", "slots");
