import express, { RequestHandler } from "express";
import Auth from "../../middlewares/Auth.Middleware";
import { AUTH_ROLE } from "../../constants/constant";
import { requireRole } from "../../middlewares/role.middleware";
import { confirmHealthPackagePurchase, getHealthPackage, getHealthPackagePurchase, listHealthPackages, listMyHealthPackages, purchaseHealthPackage } from "./HealthPackages.controller";

// Handlers hand over with next() so the answer can be formatted; "/mine" must not fall through into "/:id"
const numericId: RequestHandler = (req, _res, next) => (/^\d+$/.test(String(req.params.id)) ? next() : next("route"));

const router = express.Router();
router.use(Auth.verifyToken(), requireRole(AUTH_ROLE.CONSUMER));
router.get("/", listHealthPackages);
router.get("/mine", listMyHealthPackages);
router.get("/purchases/:purchaseId", getHealthPackagePurchase);
router.post("/purchases/:purchaseId/confirm", confirmHealthPackagePurchase);
router.get("/:id", numericId, getHealthPackage);
router.post("/:id/purchase", purchaseHealthPackage);

export default router;
