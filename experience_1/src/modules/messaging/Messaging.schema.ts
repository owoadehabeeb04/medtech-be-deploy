import Joi from "joi";

export const ListConversationsSchema = Joi.object({ q: Joi.string().trim().allow("").max(60).optional(), cursor: Joi.string().max(300).optional(), limit: Joi.number().integer().min(1).max(50).optional() }).unknown(false);
export const HistorySchema = Joi.object({ before: Joi.number().integer().min(1).optional(), after: Joi.number().integer().min(0).optional(), limit: Joi.number().integer().min(1).max(50).optional() }).oxor("before", "after").unknown(false);
export const SendMessageSchema = Joi.object({
	clientId: Joi.string().pattern(/^[A-Za-z0-9_-]{8,64}$/).required().messages({ "string.pattern.base": "clientId must be 8 to 64 letters, numbers, - or _" }),
	kind: Joi.string().valid("text", "image", "file", "audio").optional(),
	body: Joi.string().allow("").max(4000).optional(),
	attachmentId: Joi.string().guid({ version: "uuidv4" }).optional(),
}).unknown(false);
export const ReadSchema = Joi.object({ upToId: Joi.number().integer().min(0).optional() }).unknown(false);
export const DeviceTokenSchema = Joi.object({ deviceId: Joi.string().trim().min(1).max(200).required(), deviceToken: Joi.string().trim().min(10).max(4096).required(), platform: Joi.string().valid("ios", "android").required() }).unknown(false);
