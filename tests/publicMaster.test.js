import test from "node:test";
import assert from "node:assert/strict";
import { PUBLIC_MASTERS, GST_UQC, GST_TAX_TYPES, applySearch } from "../controllers/publicMasterController.js";

test("all seven masters are exposed", () => {
  assert.deepEqual([...PUBLIC_MASTERS].sort(), ["bank", "city", "country", "currency", "state", "tax-types", "uom"]);
});

test("UOM list holds GST UQC codes in value/label shape", () => {
  const kgs = GST_UQC.find((u) => u.unit_code === "KGS");
  assert.equal(kgs.value, "KGS");
  assert.equal(kgs.unit_type, "weight");
  assert.equal(new Set(GST_UQC.map((u) => u.unit_code)).size, GST_UQC.length);
});

test("GST 18% splits into CGST 9% + SGST 9%, IGST 18%", () => {
  const pick = (name) => GST_TAX_TYPES.find((t) => t.tax_name === name);
  assert.equal(pick("CGST 9%").tax_percentage, 9);
  assert.equal(pick("SGST 9%").gst_slab, 18);
  assert.equal(pick("IGST 18%").component, "IGST");
});

test("search filters by label, case-insensitive", () => {
  assert.deepEqual(applySearch([{ label: "India" }, { label: "Iran" }], "IND"), [{ label: "India" }]);
  assert.equal(applySearch([{ label: "a" }], "").length, 1);
});
