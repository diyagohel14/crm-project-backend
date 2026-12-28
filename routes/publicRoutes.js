// routes/publicRoutes.js
// No requireAuth here: open endpoints serving reference data fetched from online sources.
import { Router } from "express";
import { fetchPublicMaster, fetchAllPublicMasters, fetchBankByIfsc } from "../controllers/publicMasterController.js";

const router = Router();

//Public masters: uom, country, state, city, currency, tax-types, bank. Any list takes ?search=
router.get("/masters", fetchAllPublicMasters);                    //several in one call (?masters=country,currency,bank)
router.get("/masters/bank/ifsc/:ifsc", fetchBankByIfsc);          //bank + branch details, e.g. /masters/bank/ifsc/SBIN0000300
router.get("/masters/:master", fetchPublicMaster);                //e.g. /state?country=India, /city?country=India&state=Gujarat, /currency?base=INR, /tax-types?component=IGST

export default router;
