import { NextFunction, Request, Response, Router } from "express";
import { getLastSeedRun, removeSeed, startSeed } from "./Seed.service";

// Mounted behind the internal signature check (core/routes.ts) and only when SEED_ENABLED=true. Staging test data only.
const router: Router = Router();

router.post("/pharmacies", (req: Request, res: Response, next: NextFunction) => {
	try {
		const current = getLastSeedRun();
		if (current?.state === "running") {
			res.response = { statusCode: 409, message: "A seed run is already in progress", data: { runId: current.runId } };
			return next();
		}
		const run = startSeed(req.body?.count);
		res.response = { statusCode: 202, message: "Seeding started. Read progress with GET on this path.", data: { runId: run.runId } };
		return next();
	} catch (error) {
		return next(error);
	}
});

router.get("/pharmacies", (_req: Request, res: Response, next: NextFunction) => {
	res.response = { statusCode: 200, message: "Latest seed run", data: getLastSeedRun() || { state: "none" } };
	return next();
});

router.delete("/pharmacies", async (_req: Request, res: Response, next: NextFunction) => {
	try {
		res.response = { statusCode: 200, message: "Seed data removed", data: await removeSeed() };
		return next();
	} catch (error) {
		return next(error);
	}
});

export default router;
