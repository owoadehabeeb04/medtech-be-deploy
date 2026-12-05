import express, { ErrorRequestHandler, RequestHandler } from "express";
import multer from "multer";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { MAX_ATTACHMENT_BYTES } from "./Attachments.service";
import { getMessages, listConversations, markRead, pin, registerDevice, removeDevice, sendMessage, unpin, unreadTotal, uploadAttachment } from "./Messaging.controller";

const uuidId: RequestHandler = (req, _res, next) => (/^[0-9a-f-]{36}$/i.test(String(req.params.id)) ? next() : next("route"));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES(), files: 1 } }).single("file");
// A file over the limit is a clear 413, not a server error
const uploadGuard: RequestHandler = (req, res, next) =>
	upload(req, res, (error: unknown) => {
		if (!error) return next();
		const tooBig = (error as any)?.code === "LIMIT_FILE_SIZE";
		return res.status(tooBig ? 413 : 400).json({ message: tooBig ? "That file is too large" : "The upload could not be read", statusCode: tooBig ? 413 : 400, errors: {} });
	});
void (undefined as unknown as ErrorRequestHandler);

// Mounted at /messages. Doctors and patients use the same endpoints; the signed-in role decides which side they are.
const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.DOCTOR, AUTH_ROLE.CONSUMER));
router.get("/conversations", listConversations);
router.get("/unread-count", unreadTotal);
router.get("/conversations/:id/messages", uuidId, getMessages);
router.post("/conversations/:id/messages", uuidId, sendMessage);
router.post("/conversations/:id/read", uuidId, markRead);
router.put("/conversations/:id/pin", uuidId, pin);
router.delete("/conversations/:id/pin", uuidId, unpin);
router.post("/conversations/:id/attachments", uuidId, uploadGuard, uploadAttachment);
router.post("/devices", requireRole(AUTH_ROLE.CONSUMER), registerDevice);
router.delete("/devices/:deviceId", requireRole(AUTH_ROLE.CONSUMER), removeDevice);

export default router;
