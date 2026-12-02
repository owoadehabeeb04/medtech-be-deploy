import { Router } from "express";
import { jobsOverview, runJobNow } from "./Jobs.controller";

// Mounted behind the internal signature check (see core/routes.ts)
const router: Router = Router();

router.get("/", jobsOverview);
router.post("/:name/run", runJobNow);

export default router;
