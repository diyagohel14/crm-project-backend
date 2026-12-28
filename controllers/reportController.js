// controllers/reportController.js
//
// Reports for every module, mounted at /api/reports. The reports themselves are
// declared in constants/reportDefinitions.js.

import { REPORTS, REPORT_MODULES } from "../constants/reportDefinitions.js";
import { httpError } from "../services/crmService.js";
import { hr as handle } from "../services/hr/hrContext.js";
import { describeReport, readPeriod, runReport } from "../services/reportService.js";

// Filters that turn the dashboard into "everything about this project / party".
const ENTITY_FILTERS = ["project_id", "party_id"];

async function missingPermission(c, def) {
    for (const permission of def.permissions) if (!(await c.can(permission))) return permission;
    return null;
}

async function allowedReports(c, filter = () => true) {
    const allowed = [];
    for (const def of Object.values(REPORTS)) {
        if (filter(def) && !(await missingPermission(c, def))) allowed.push(def);
    }
    return allowed;
}

const contextFor = async (c, def) => ({ companyId: c.companyId, scopeIds: def.scope ? await c.scope() : null });

/** Tables or columns a tenant has not migrated to yet. */
const isMissingSchema = (err) => ["42P01", "42703"].includes(err.code);

/** Runs several reports; one that fails is reported in place instead of losing the whole page. */
async function runMany(c, defs, query, options) {
    return Promise.all(defs.map(async (def) => {
        try {
            return await runReport(c.pool, def, query, await contextFor(c, def), options);
        } catch (err) {
            if (err.status && err.status < 500) throw err; // bad filter: the caller's mistake, same for every report
            console.error(`[reports:${def.key}]`, err);
            return {
                report: def.key, title: def.title, module: def.module,
                error: isMissingSchema(err) ? "This module is not set up in the company database" : "Failed to load this report",
            };
        }
    }));
}

function groupByModule(results) {
    const grouped = {};
    for (const { module, ...result } of results) (grouped[module] ??= []).push(result);
    return grouped;
}

/** GET /api/reports - the reports this user may open, grouped by module. */
export const listReports = handle(async (c) => {
    const defs = await allowedReports(c);
    return { message: "Reports list", modules: groupByModule(defs.map((def) => ({ module: def.module, ...describeReport(def) }))) };
});

/**
 * GET /api/reports/dashboard?from=&to=&project_id=&party_id=
 * Totals of every module in one response. With project_id / party_id only the
 * reports that can be narrowed to it are returned.
 */
export const getReportDashboard = handle(async (c) => {
    const period = readPeriod(c.query);
    const query = { from: c.query.from, to: c.query.to };
    const entities = ENTITY_FILTERS.filter((name) => String(c.query[name] ?? "").trim() !== "");
    for (const name of entities) query[name] = c.query[name];

    const defs = await allowedReports(c, (def) => def.dashboard && entities.every((name) => name in def.filters));
    const results = await runMany(c, defs, query, { withRows: false });
    return { message: "Reports dashboard", ...period, modules: groupByModule(results) };
});

/** GET /api/reports/module/:module - every report of one module with its rows. */
export const getModuleReports = handle(async (c) => {
    const { module } = c.params;
    if (!REPORT_MODULES.includes(module)) throw httpError(404, `Unknown report module. Available: ${REPORT_MODULES.join(", ")}`);
    const defs = await allowedReports(c, (def) => def.module === module);
    if (!defs.length) throw httpError(403, `You do not have permission to view any ${module} report`);
    // The reports share few columns, so a common sort order is not meaningful here.
    const { sort_by, sort_order, ...query } = c.query;
    const results = await runMany(c, defs, { limit: 20, ...query });
    return { message: `${module} reports`, module, reports: results };
});

/** GET /api/reports/:report - rows, columns and totals of one report. */
export const getReport = handle(async (c) => {
    const { report } = c.params;
    if (!Object.hasOwn(REPORTS, report)) throw httpError(404, "Report not found. GET /api/reports lists the available reports");
    const def = REPORTS[report];
    const missing = await missingPermission(c, def);
    if (missing) throw httpError(403, `Missing required permission: ${missing}`);
    try {
        return { message: def.title, ...(await runReport(c.pool, def, c.query, await contextFor(c, def))) };
    } catch (err) {
        if (isMissingSchema(err)) {
            console.error(`[reports:${report}]`, err);
            throw httpError(409, "This module is not set up in the company database");
        }
        throw err;
    }
});
