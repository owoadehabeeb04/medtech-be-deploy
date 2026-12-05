import { ApiResponse } from "../../utils/common.dto";

/** A normal "no" with a stable code the app can act on. Thrown from services; turned into an ApiResponse at the edge. */
export class FinanceError extends Error {
	constructor(readonly statusCode: number, message: string, readonly code: string, readonly data: Record<string, any> = {}) {
		super(message);
		this.name = "FinanceError";
	}
	toResponse(): ApiResponse {
		return { status: false, code: this.statusCode, message: this.message, data: { code: this.code, ...this.data } };
	}
}

export const asResponse = async (work: () => Promise<ApiResponse>): Promise<ApiResponse> => {
	try {
		return await work();
	} catch (error) {
		if (error instanceof FinanceError) return error.toResponse();
		throw error;
	}
};
