import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import AwsUtil_s3 from "../../utils/aws.s3";
import { ChatError } from "./ChatError";
import { Conversation } from "./Conversation.model";
import { MessagingService } from "./Messaging.service";

const db = () => Conversation.sequelize!;
export const MAX_ATTACHMENT_BYTES = () => Math.max(Number(process.env.CHAT_MAX_ATTACHMENT_MB) || 10, 1) * 1024 * 1024;
const MAX_AUDIO_SECONDS = 300;

export interface Sniffed {
	kind: "image" | "file" | "audio";
	mime: string;
	ext: string;
}

const ascii = (buf: Buffer, from: number, to: number) => buf.subarray(from, to).toString("latin1");

/**
 * What the file REALLY is, from its first bytes. The name and the type the phone claims are not trusted: a program renamed to .jpg is
 * refused. Returns null for anything that is not an accepted image, document or voice note.
 */
export const sniffFile = (buf: Buffer, originalName: string): Sniffed | null => {
	if (buf.length < 12) return null;
	const name = originalName.toLowerCase();
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: "image", mime: "image/jpeg", ext: "jpg" };
	if (ascii(buf, 1, 4) === "PNG" && buf[0] === 0x89) return { kind: "image", mime: "image/png", ext: "png" };
	if (ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WEBP") return { kind: "image", mime: "image/webp", ext: "webp" };
	if (ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WAVE") return { kind: "audio", mime: "audio/wav", ext: "wav" };
	if (ascii(buf, 4, 8) === "ftyp") {
		const brand = ascii(buf, 8, 12);
		if (["heic", "heix", "heim", "heis", "mif1", "msf1"].includes(brand)) return { kind: "image", mime: "image/heic", ext: "heic" };
		// Voice notes recorded on phones are MPEG-4 audio; only accepted when they say so by name, so video is not let in
		if (["M4A ", "isom", "mp42", "iso2"].includes(brand) && /\.m4a$/.test(name)) return { kind: "audio", mime: "audio/mp4", ext: "m4a" };
		return null;
	}
	if (ascii(buf, 0, 5) === "%PDF-") return { kind: "file", mime: "application/pdf", ext: "pdf" };
	if (ascii(buf, 0, 4) === "OggS") return { kind: "audio", mime: "audio/ogg", ext: "ogg" };
	if (ascii(buf, 0, 3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0)) {
		// ADTS (aac) frames start 0xFFF1 / 0xFFF9; the rest of this family is mp3
		if (buf[0] === 0xff && (buf[1] === 0xf1 || buf[1] === 0xf9)) return { kind: "audio", mime: "audio/aac", ext: "aac" };
		return { kind: "audio", mime: "audio/mpeg", ext: "mp3" };
	}
	if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04 && name.endsWith(".docx")) return { kind: "file", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" };
	if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 && name.endsWith(".doc")) return { kind: "file", mime: "application/msword", ext: "doc" };
	return null;
};

const cleanName = (name: string) => name.replace(/[^\w.\- ()]/g, "_").slice(0, 120) || "file";

export class AttachmentsService {
	static async upload(userId: number, conversationId: string, file: { buffer: Buffer; originalname: string; size: number } | undefined, durationSec?: number) {
		const { row } = await MessagingService.loadForUser(conversationId, userId);
		if (!file || !file.buffer?.length) throw new ChatError(400, "Choose a file to send", "FILE_REQUIRED");
		if (file.size > MAX_ATTACHMENT_BYTES()) throw new ChatError(413, `Files can be at most ${Math.round(MAX_ATTACHMENT_BYTES() / 1024 / 1024)} MB`, "FILE_TOO_LARGE");
		const window = await MessagingService.windowFor(Number(row.doctor_id), Number(row.patient_id));
		if (!window.open) throw new ChatError(403, window.reason || "This conversation is closed", "CHAT_CLOSED");

		const found = sniffFile(file.buffer, file.originalname);
		if (!found) throw new ChatError(415, "That file type is not supported. Send a photo, a PDF or Word document, or a voice note.", "UNSUPPORTED_FILE");
		let duration: number | null = null;
		if (found.kind === "audio") {
			duration = Math.round(Number(durationSec));
			if (!Number.isFinite(duration) || duration < 1) duration = null;
			if (duration !== null && duration > MAX_AUDIO_SECONDS) throw new ChatError(400, "Voice notes can be at most 5 minutes", "AUDIO_TOO_LONG");
		}

		const id = crypto.randomUUID();
		const key = `chat/${conversationId}/${id}.${found.ext}`;
		const stored = await new AwsUtil_s3().upload(file.buffer.toString("base64"), found.mime, key);
		await db().query(
			`INSERT INTO message_attachments (id, conversation_id, uploader_id, kind, storage_key, url, file_name, mime, size, duration_sec, created_at)
			 VALUES (:id, :conversationId, :userId, :kind, :key, :url, :name, :mime, :size, :duration, now())`,
			{ replacements: { id, conversationId, userId, kind: found.kind, key: stored.key || key, url: stored.location, name: cleanName(file.originalname), mime: found.mime, size: file.size, duration }, type: QueryTypes.INSERT }
		);
		return { status: true, code: 201, message: "File uploaded", data: { attachmentId: id, kind: found.kind, name: cleanName(file.originalname), mime: found.mime, size: file.size, durationSec: duration, url: stored.location } };
	}

	/** Files that were uploaded but never sent are removed from the list after a day (the stored object is cleaned by the bucket's lifecycle rule). */
	static async purgeUnsent(): Promise<number> {
		const [, meta]: any = await db().query(`DELETE FROM message_attachments WHERE used_at IS NULL AND created_at < now() - interval '1 day'`);
		return Number(meta?.rowCount || 0);
	}
}
