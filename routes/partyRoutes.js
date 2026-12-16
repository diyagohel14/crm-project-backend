// routes/partyRoutes.js

import { Router } from "express";
import { requireAuth, requirePermission } from "../middleware/authMiddleware.js";
import {
    viewCustomers, createCustomers, updateCustomers, deleteCustomers,
    viewVendors, createVendors, updateVendors, deleteVendors
} from "../controllers/partyController.js";
import { downloadPartyImportTemplate, exportParties, importParties } from "../controllers/partyImportController.js";
import { uploadExcelFile } from "../middleware/uploadMiddleware.js";

const router = Router();

//Bulk import from Excel (.xlsx) / CSV: multipart/form-data, field "file".
//?dryRun=true validates only, ?skipInvalid=true saves the valid rows.
router.get("/customers/import/template",
    requireAuth, requirePermission("customer:create"),
    downloadPartyImportTemplate("CUSTOMER"));
router.post("/customers/import",
    requireAuth, requirePermission("customer:create"),
    uploadExcelFile("file"), importParties("CUSTOMER"));
router.get("/vendors/import/template",
    requireAuth, requirePermission("vendor:create"),
    downloadPartyImportTemplate("VENDOR"));
router.post("/vendors/import",
    requireAuth, requirePermission("vendor:create"),
    uploadExcelFile("file"), importParties("VENDOR"));

//Excel export, ?status=active|inactive|blacklisted (declared before /:customerId and /:vendorId so "export" isn't read as an id)
router.get("/customers/export",
    requireAuth, requirePermission("customer:view"),
    exportParties("CUSTOMER"));
router.get("/vendors/export",
    requireAuth, requirePermission("vendor:view"),
    exportParties("VENDOR"));

//Customer
router.get("/customers", 
    requireAuth, requirePermission("customer:view"), 
    viewCustomers);    //89
router.get("/customers/:customerId", 
    requireAuth, requirePermission("customer:view"), 
    viewCustomers);
router.post("/customers", 
    requireAuth, requirePermission("customer:create"),
    createCustomers);  //90
router.put("/customers/:customerId", 
    requireAuth, requirePermission("customer:update"), 
    updateCustomers);   //91
router.delete("/customers/:customerId", 
    requireAuth, requirePermission("customer:delete"),
    deleteCustomers);   //92


//Vendor
router.get("/vendors", 
    requireAuth, requirePermission("vendor:view"), 
    viewVendors);    //93
router.get("/vendors/:vendorId", 
    requireAuth, requirePermission("vendor:view"), 
    viewVendors);
router.post("/vendors", 
    requireAuth, requirePermission("vendor:create"), 
    createVendors);    //94
router.put("/vendors/:vendorId", 
    requireAuth, requirePermission("vendor:update"),
    updateVendors); //95
router.delete("/vendors/:vendorId", 
    requireAuth, requirePermission("vendor:delete"),
    deleteVendors); //96


export default router;