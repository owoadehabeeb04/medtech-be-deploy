import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";

export interface PushMessage {
	title: string;
	body: string;
	data?: Record<string, string>;
	/** Messages with the same key replace each other on the phone, so five messages from one chat show as one */
	collapseKey?: string;
}

export interface PushResult {
	successCount: number;
	/** Tokens Firebase says no longer exist; the caller switches them off so they are not tried again */
	invalidTokens: string[];
	/** Tokens that failed for a reason that may pass (network, quota): the whole push is retried later */
	retryable: boolean;
}

export type PushSender = (tokens: string[], message: PushMessage) => Promise<PushResult>;

const INVALID_CODES = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token", "messaging/invalid-argument"]);

/** Same Firebase project and credentials as Google sign-in. Null when they are not set (push is then skipped, never an error). */
const getMessagingClient = () => {
	const account = process.env.FIREBASE_SERVICE_ACCOUNT_JSON ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON) : undefined;
	const projectId = process.env.FIREBASE_PROJECT_ID || account?.project_id;
	const clientEmail = account?.client_email || process.env.FIREBASE_CLIENT_EMAIL;
	const privateKey = account?.private_key || process.env.FIREBASE_PRIVATE_KEY;
	if (!projectId || !clientEmail || !privateKey) return null;
	const name = `medtech-push-${projectId}`;
	const app = getApps().find((candidate) => candidate.name === name) || initializeApp({ projectId, credential: cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, "\n") }) }, name);
	return getMessaging(app);
};
void applicationDefault;

export const isPushConfigured = (): boolean => {
	try {
		return getMessagingClient() !== null;
	} catch {
		return false;
	}
};

/** The real sender. Tests pass their own, so nothing is sent to Firebase from a test. */
export const firebaseSender: PushSender = async (tokens, message) => {
	const messaging = getMessagingClient();
	if (!messaging) return { successCount: 0, invalidTokens: [], retryable: false };
	const response = await messaging.sendEachForMulticast({
		tokens,
		notification: { title: message.title, body: message.body },
		data: message.data,
		android: { priority: "high", ...(message.collapseKey ? { collapseKey: message.collapseKey } : {}) },
		apns: { payload: { aps: { sound: "default", ...(message.collapseKey ? { "thread-id": message.collapseKey } : {}) } } },
	});
	const invalidTokens: string[] = [];
	let retryable = false;
	response.responses.forEach((result, index) => {
		if (result.success) return;
		const code = (result.error as any)?.code as string | undefined;
		if (code && INVALID_CODES.has(code)) invalidTokens.push(tokens[index]);
		else retryable = true;
	});
	return { successCount: response.successCount, invalidTokens, retryable: retryable && response.successCount === 0 };
};
