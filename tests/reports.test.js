import test from "node:test";
import assert from "node:assert/strict";
import { REPORTS } from "../constants/reportDefinitions.js";
import { DEFAULT_PERMISSIONS } from "../constants/defaultPermissions.js";
import { buildReportQuery, describeReport, runReport } from "../services/reportService.js";

const ctx = { companyId: 7, scopeIds: null };

test("every report is well formed and only uses permissions that exist", () => {
  const known = new Set(DEFAULT_PERMISSIONS.map((p) => p.permissionName));
  for (const def of Object.values(REPORTS)) {
    assert.ok(def.permissions.length, def.key);
    for (const p of def.permissions) assert.ok(known.has(p), `${def.key}: ${p}`);
    const columns = def.columns.map((c) => c.key);
    assert.equal(new Set(columns).size, columns.length, `${def.key}: duplicate column`);
    for (const c of [...def.totalsBy, ...def.search]) assert.ok(columns.includes(c), `${def.key}: ${c}`);
    // money in document currency must never be added across currencies
    if (columns.includes("currency_code") && def.columns.some((c) => c.sum && c.type === "money")) {
      assert.ok(def.totalsBy.includes("currency_code"), `${def.key}: totals mix currencies`);
    }
  }
});

test("every report binds exactly the parameters its SQL references, with all filters on", () => {
  for (const def of Object.values(REPORTS)) {
    const query = { from: "2026-04-01", to: "2026-12-31", search: "x" };
    for (const [name, [, kind]] of Object.entries(def.filters)) query[name] = kind === "text" ? "x" : "3";
    const built = buildReportQuery(def, query, { companyId: 7, scopeIds: [1, 2] });
    for (const { text, params } of [built.rows, built.totals]) {
      const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      assert.deepEqual([...used].sort((a, b) => a - b), params.map((_, i) => i + 1), def.key);
      assert.equal(params[0], 7);
    }
  }
});

test("filter values are bound, never placed in the SQL", () => {
  const evil = "x'; DROP TABLE users; --";
  const { rows } = buildReportQuery(REPORTS["sales-register"], { status: evil, search: evil }, ctx);
  assert.doesNotMatch(rows.text, /DROP TABLE/);
  assert.ok(rows.params.includes(evil));
});

test("bad input is a 400", () => {
  const def = REPORTS["sales-register"];
  for (const query of [
    { from: "2026-13-01" }, { from: "2026-05-01", to: "2026-04-01" }, { party_id: "abc" }, { party_id: "99999999999" },
    { sort_by: "1; SELECT 1" }, { sort_by: "invoice_no", sort_order: "up" }, { status: ["a", "b"] },
  ]) assert.throws(() => buildReportQuery(def, query, ctx), (e) => e.status === 400, JSON.stringify(query));
});

test("HR reports are limited to the reporting line when the caller has a scope", () => {
  const def = REPORTS["employee-register"];
  assert.match(buildReportQuery(def, {}, { companyId: 7, scopeIds: [] }).rows.text, /e\.employee_id = ANY\(\$2::int\[\]\)/);
  assert.doesNotMatch(buildReportQuery(def, {}, ctx).rows.text, /ANY\(/);
});

test("runReport converts numerics and adds up the record count", async () => {
  const pool = {
    query: async (text) => (/LIMIT \$/.test(text)
      ? { rows: [{ invoice_id: 1, total_amount: "118.50" }] }
      : { rows: [{ currency_code: "INR", status: "sent", record_count: 2, total_amount: "118.50" }, { currency_code: "USD", status: "sent", record_count: 1, total_amount: "5.00" }] }),
  };
  const out = await runReport(pool, REPORTS["sales-register"], { limit: "5000" }, ctx);
  assert.equal(out.total_records, 3);
  assert.equal(out.data[0].total_amount, 118.5);
  assert.equal(out.totals[1].total_amount, 5);
  assert.equal(out.limit, 500);
  assert.ok(describeReport(REPORTS["sales-register"]).filters.includes("project_id"));
});
