import express from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import {
	addFavoriteConsultant,
	getAnyConsultantAvailability,
	getConsultant,
	getConsultantAvailability,
	getConsultantCalendar,
	getConsultantReviews,
	getConsultationTypes,
	listConsultants,
	listFavoriteConsultants,
	markReviewHelpful,
	removeFavoriteConsultant,
	unmarkReviewHelpful,
} from "./Consultants.controller";

const verifyToken = Auth.verifyToken();
const patientOnly = [verifyToken, requireRole(AUTH_ROLE.CONSUMER)];

export const consultantsRouter = express.Router();
consultantsRouter.use(...patientOnly);
consultantsRouter.get("/", listConsultants);
consultantsRouter.get("/:id/availability/calendar", getConsultantCalendar);
consultantsRouter.get("/:id/availability", getConsultantAvailability);
consultantsRouter.get("/:id/reviews", getConsultantReviews);
consultantsRouter.get("/:id", getConsultant);

export const consultationTypesRouter = express.Router();
consultationTypesRouter.use(...patientOnly);
consultationTypesRouter.get("/", getConsultationTypes);

export const favoritesRouter = express.Router();
favoritesRouter.use(...patientOnly);
favoritesRouter.get("/consultants", listFavoriteConsultants);
favoritesRouter.post("/consultants/:id", addFavoriteConsultant);
favoritesRouter.delete("/consultants/:id", removeFavoriteConsultant);

export const reviewVotesRouter = express.Router();
reviewVotesRouter.use(...patientOnly);
reviewVotesRouter.post("/:reviewId/helpful", markReviewHelpful);
reviewVotesRouter.delete("/:reviewId/helpful", unmarkReviewHelpful);

export const anyAvailabilityRouter = express.Router();
anyAvailabilityRouter.use(...patientOnly);
anyAvailabilityRouter.get("/any", getAnyConsultantAvailability);
