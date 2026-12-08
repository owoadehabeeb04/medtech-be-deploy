import { NextFunction, Request, Response, Router } from "express";
import { getLastSeedRun, prepareDoctor, removeSeed, repairSeedLogins, seedStartingSoon, startSeed } from "./Seed.service";

// Mounted behind the internal signature check (core/routes.ts) and only when SEED_ENABLED=true. Staging test data only.
const router: Router = Router();

router.post("/doctor-requests", (req: Request, res: Response, next: NextFunction) => {
	try {
		const { doctorEmail, patients, requests } = req.body || {};
		if (!doctorEmail || typeof doctorEmail !== "string") {
			res.response = { statusCode: 400, message: "doctorEmail is required" };
			return next();
		}
		const current = getLastSeedRun();
		if (current?.state === "running") {
			res.response = { statusCode: 409, message: "A seed run is already in progress", data: { runId: current.runId } };
			return next();
		}
		const run = startSeed({ doctorEmail, patients, requests });
		res.response = { statusCode: 202, message: "Seeding started. Read progress with GET on this path.", data: { runId: run.runId } };
		return next();
	} catch (error) {
		return next(error);
	}
});

router.post("/doctor-ready", async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { doctorEmail, types } = req.body || {};
		if (!doctorEmail || typeof doctorEmail !== "string") {
			res.response = { statusCode: 400, message: "doctorEmail is required" };
			return next();
		}
		res.response = { statusCode: 200, message: "Doctor is ready to be booked", data: await prepareDoctor(doctorEmail, Array.isArray(types) ? types : undefined) };
		return next();
	} catch (error) {
		res.response = { statusCode: 400, message: (error as Error).message };
		return next();
	}
});

router.post("/doctor-soon", async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { doctorEmail, minutes, status } = req.body || {};
		if (!doctorEmail || typeof doctorEmail !== "string") {
			res.response = { statusCode: 400, message: "doctorEmail is required" };
			return next();
		}
		const list = (Array.isArray(minutes) && minutes.length ? minutes : [5, 10]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 120).slice(0, 6);
		if (!list.length) {
			res.response = { statusCode: 400, message: "minutes must be whole numbers between 1 and 120" };
			return next();
		}
		const target = status === "pending" ? "pending" : "confirmed";
		res.response = { statusCode: 200, message: "Appointments created", data: await seedStartingSoon(doctorEmail, list, target) };
		return next();
	} catch (error) {
		res.response = { statusCode: 400, message: (error as Error).message };
		return next();
	}
});

router.post("/repair-logins", async (_req: Request, res: Response, next: NextFunction) => {
	try {
		res.response = { statusCode: 200, message: "Seed patient logins checked", data: await repairSeedLogins() };
		return next();
	} catch (error) {
		return next(error);
	}
});

router.get("/doctor-requests", (_req: Request, res: Response, next: NextFunction) => {
	res.response = { statusCode: 200, message: "Latest seed run", data: getLastSeedRun() || { state: "none" } };
	return next();
});

router.delete("/doctor-requests", async (_req: Request, res: Response, next: NextFunction) => {
	try {
		res.response = { statusCode: 200, message: "Seed data removed", data: await removeSeed() };
		return next();
	} catch (error) {
		return next(error);
	}
});

export default router;
