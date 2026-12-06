import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload as DefaultJwtPayload } from "jsonwebtoken";
import { applicationConfig } from "../config";
import { ERR_USER } from "../constants/error-codes";
import { UserToken } from "../modules/user_token/UserToken.model";
import { User } from "../modules/users/User.model";
import { AuthenticatedUser } from "../core/context";
import { normalizeAuthRole } from "../utils/auth-role";

interface JwtPayload extends DefaultJwtPayload {
	id: number;
	role?: string;
	permissions?: string[];
}

const UNAUTHORIZED_STATUS = 401;

class Authentication {
	static verifyToken() {
		return async (req: Request, res: Response, next: NextFunction) => {
			const { manageApplicationErrors, errorCode } = req.context;

			try {
				const authHeader = req.headers.authorization;

				if (!authHeader || !authHeader.startsWith("Bearer ")) {
					return next(
						manageApplicationErrors({
							message: "Authorization header missing or malformed",
							statusCode: UNAUTHORIZED_STATUS,
							errorCode: errorCode(ERR_USER, "01A"),
						})
					);
				}

				const token = authHeader.split(" ")[1];

				// Verify and decode token
				const tokenData = jwt.verify(token, applicationConfig.tokenSecret) as JwtPayload;
				const t0 = Date.now();
				const activeSession = await UserToken.findByAccessToken(token);
				const tSession = Date.now() - t0;

				if (!activeSession || activeSession.userId !== tokenData.id) {
					return next(
						manageApplicationErrors({
							message: "Your session is not valid. Please sign in again.",
							statusCode: UNAUTHORIZED_STATUS,
							errorCode: errorCode(ERR_USER, "04A"),
						})
					);
				}

				//Get user from DB
				const t1 = Date.now();
				const user = await User.findById(tokenData.id);
				const tUser = Date.now() - t1;
				if (tSession + tUser > 1000) console.warn(`[SlowAuth] ${req.method} ${req.originalUrl.split("?")[0]} session=${tSession}ms user=${tUser}ms`);

				if (!user) {
					return next(
						manageApplicationErrors({
							message: "We could not find your account. Please sign in again, or contact support if this keeps happening.",
							statusCode: UNAUTHORIZED_STATUS,
							errorCode: errorCode(ERR_USER, "02A"),
						})
					);
				}

				
				const plainUser = user.get({ plain: true }) as unknown as Record<string, any>;

				req.context.user = {
					...plainUser,
					permissions: tokenData.permissions || [],
					role: normalizeAuthRole(tokenData.role || plainUser.userType) || undefined,
				} as AuthenticatedUser;

				next();
			} catch (err: any) {
				if (err.name === "TokenExpiredError") {
					return next(
						manageApplicationErrors({
							message: "Token expired",
							statusCode: UNAUTHORIZED_STATUS,
							errorCode: errorCode(ERR_USER, "03A"),
						})
					);
				}

				// Only a bad token is "unauthorised". A database or network failure must not look like a bad login, or the app signs people out.
				if (err.name !== "JsonWebTokenError" && err.name !== "NotBeforeError") {
					console.error("[Auth] could not verify the session:", err.name, err.message);
					return next(
						manageApplicationErrors({
							message: "Service temporarily unavailable. Please try again.",
							statusCode: 503,
							errorCode: errorCode(ERR_USER, "05A"),
						})
					);
				}

				return next(
					manageApplicationErrors({
						message: "Your session is not valid. Please sign in again.",
						statusCode: UNAUTHORIZED_STATUS,
						errorCode: errorCode(ERR_USER, "04A"),
					})
				);
			}
		};
	}

}

//module.exports = Authentication;
export default Authentication;
