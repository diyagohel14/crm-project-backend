import test from "node:test";
import assert from "node:assert/strict";
import { buildDropdownQuery, MASTER_DROPDOWNS } from "../controllers/masterDropdownController.js";

test("dropdown query returns active rows with value/label by default", () => {
  const { text, params } = buildDropdownQuery("country", {}, 7);
  assert.match(text, /country_id AS value, country_name AS label/);
  assert.match(text, /FROM country_mst WHERE is_deleted = FALSE AND status = 'active'/);
  assert.deepEqual(params, []);
});

test("include_inactive drops the status filter for table views", () => {
  const { text } = buildDropdownQuery("country", { include_inactive: "true" }, 7);
  assert.doesNotMatch(text, /status = 'active'/);
});

test("company-scoped masters filter on the caller's company and filters are bound", () => {
  const { text, params } = buildDropdownQuery("document-series", { document_type_id: "3", unknown: "x" }, 7);
  assert.match(text, /company_id = \$1 AND document_type_id = \$2/);
  assert.deepEqual(params, [7, "3"]);
  assert.doesNotMatch(text, /unknown/);
});

test("masters without a status column never filter on it", () => {
  const { text } = buildDropdownQuery("departments", {}, 7);
  assert.doesNotMatch(text, /status/);
});

test("unknown masters are rejected and every master builds a query", () => {
  assert.equal(buildDropdownQuery("users", {}, 7), null);
  for (const key of Object.keys(MASTER_DROPDOWNS)) assert.ok(buildDropdownQuery(key, {}, 1).text);
});

test("masters without is_deleted skip the soft-delete filter", () => {
  const { text } = buildDropdownQuery("lead-sources", {}, 7);
  assert.match(text, /FROM lead_sources WHERE TRUE AND status = 'active'/);
  assert.match(buildDropdownQuery("item-types", {}, 7).text, /is_deleted = FALSE AND status = 'active' AND company_id = \$1/);
});
