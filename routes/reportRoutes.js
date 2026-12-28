// routes/reportRoutes.js  (mounted at /api/reports)
//
// Read-only. Each report needs the "view" permission(s) of the data it shows;
// the controller checks them because they depend on the requested report.

import { Router } from "express";
import { getModuleReports, getReport, getReportDashboard, listReports } from "../controllers/reportController.js";
import { requireAuth } from "../middleware/authMiddleware.js";

const router = Router();
router.use(requireAuth);

router.get("/", listReports);
router.get("/dashboard", getReportDashboard);
router.get("/module/:module", getModuleReports);
router.get("/:report", getReport);

export default router;
