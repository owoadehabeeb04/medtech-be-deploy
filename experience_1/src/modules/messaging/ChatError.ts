/** A chat problem the app should show as a message, with a stable code to branch on. */
export class ChatError extends Error {
	constructor(public httpCode: number, message: string, public code: string) {
		super(message);
	}
}

export const asChatResponse = async <T>(fn: () => Promise<T>): Promise<T | { status: false; code: number; message: string; data: { code: string } }> => {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof ChatError) return { status: false, code: error.httpCode, message: error.message, data: { code: error.code } };
		throw error;
	}
};
