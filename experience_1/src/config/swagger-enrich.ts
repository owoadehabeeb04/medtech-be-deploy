import { swaggerSamples } from "./swagger-samples";

const METHODS = ["get", "post", "put", "patch", "delete"];
const JSON_TYPE = "application/json";

const STANDARD_ERRORS: Record<string, { description: string; example: Record<string, unknown> }> = {
	"400": { description: "Validation failed or the request breaks a rule. `errors` lists each bad field when validation failed.", example: { message: "Validation failed: \"field\" is required", errorCode: "USR_301A", statusCode: 400, errors: { field: "\"field\" is required" } } },
	"401": { description: "Missing, invalid or expired access token. Refresh the token with POST /auth/refresh-token, or sign in again.", example: { message: "Your session is not valid. Please sign in again.", errorCode: "USR_04A", statusCode: 401 } },
	"403": { description: "Signed in, but this account type or permission cannot use this endpoint.", example: { message: "Your account does not have access to this. Check that you are signed in as the right kind of user (doctor or patient).", errorCode: "USR_0RC", statusCode: 403, errors: {} } },
	"500": { description: "Unexpected server error. Safe to retry reads; for writes use the same Idempotency-Key or clientId where the endpoint supports one.", example: { message: "Something went wrong", errorCode: "SYS_500", statusCode: 500 } },
};
const SUCCESS_TEXT: Record<string, string> = { "200": "Success", "201": "Created" };

const errorContent = (example: unknown) => ({ [JSON_TYPE]: { schema: { $ref: "#/components/schemas/ErrorResponse" }, example } });

/**
 * Fills in what the JSDoc comments leave out, without ever overriding what a person wrote:
 *  - a response with no schema gets one inferred from real responses (swagger-samples.ts), plus a realistic example;
 *  - a response with a schema but no example gets the example;
 *  - signed-in endpoints get 401, endpoints with input get 400, every endpoint gets 500, all pointing at ErrorResponse.
 */
/** Operations that answer exactly like another one that was recorded (same sign-in result), so they borrow its samples */
const SAME_AS: Record<string, string> = {
	"post /api/v1/main/auth/google": "post /api/v1/main/auth/login",
};

export const enrichSpec = (spec: any): any => {
	for (const [route, operations] of Object.entries<any>(spec.paths || {})) {
		for (const method of METHODS) {
			const op = operations[method];
			if (!op) continue;
			op.responses ||= {};
			const samples = swaggerSamples[`${method} ${route}`] || swaggerSamples[SAME_AS[`${method} ${route}`]] || {};

			for (const [status, sample] of Object.entries(samples)) {
				const isError = Number(status) >= 400;
				const existing = op.responses[status];
				if (!existing) {
					op.responses[status] = isError
						? { description: STANDARD_ERRORS[status]?.description || "Error", content: errorContent(sample.example) }
						: { description: SUCCESS_TEXT[status] || "Success", content: { [JSON_TYPE]: { schema: sample.schema, example: sample.example } } };
					continue;
				}
				const media = (existing.content ||= {})[JSON_TYPE] || ((existing.content[JSON_TYPE] = {}), existing.content[JSON_TYPE]);
				if (!media.schema) media.schema = isError ? { $ref: "#/components/schemas/ErrorResponse" } : sample.schema;
				if (media.example === undefined && !media.examples) media.example = sample.example;
			}

			const secured = Array.isArray(op.security) ? op.security.some((s: any) => s.bearerAuth) : false;
			const hasInput = !!op.requestBody || (op.parameters || []).some((p: any) => p.in === "query" || p.in === "path");
			const wanted = ["500", ...(secured ? ["401"] : []), ...(hasInput ? ["400"] : [])];
			for (const status of wanted) {
				if (op.responses[status]) continue;
				op.responses[status] = { description: STANDARD_ERRORS[status].description, content: errorContent(STANDARD_ERRORS[status].example) };
			}
			// 2xx-only success text, so a response that was left bare reads properly
			for (const [status, response] of Object.entries<any>(op.responses)) {
				if (!response.description) response.description = SUCCESS_TEXT[status] || STANDARD_ERRORS[status]?.description || "Response";
			}
		}
	}
	return spec;
};
