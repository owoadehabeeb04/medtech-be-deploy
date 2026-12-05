import { Router } from "express";
import { getReport, listReports, runNow } from "./Reconciliation.controller";

// Mounted behind the internal signature check (see core/routes.ts). "run" is registered before ":date" so it is not read as a date.
const router: Router = Router();

router.get("/", listReports);
router.post("/run", runNow);
router.get("/:date", getReport);

export default router;
