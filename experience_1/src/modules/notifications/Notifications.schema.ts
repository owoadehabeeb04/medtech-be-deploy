import Joi from "joi";

export const NotificationListSchema = Joi.object({
	cursor: Joi.string().max(200).optional(),
	limit: Joi.number().integer().min(1).max(50).optional(),
	unread: Joi.boolean().optional(),
}).unknown(false);
