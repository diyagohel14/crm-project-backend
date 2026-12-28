// services/reportService.js
//
// Turns an entry of constants/reportDefinitions.js plus a query string into SQL.
// Identifiers only ever come from the definitions; request values are always bind
// parameters.

import { httpError } from "./crmService.js";
import { isYmd } from "./hr/hrDates.js";
import { paging } from "./hr/hrContext.js";

const NUMERIC = new Set(["number", "money"]);
const INT_MAX = 2147483647;

/** Trimmed single value, or null when absent / blank. */
function queryValue(query, name) {
    const raw = query[name];
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string" && typeof raw !== "number") throw httpError(400, `${name} must be a single value`);
    return String(raw).trim() || null;
}

function readInteger(value, name, min) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > INT_MAX) throw httpError(400, `${name} must be a whole number${min ? " greater than zero" : ""}`);
    return n;
}

export function readPeriod(query) {
    const from = queryValue(query, "from");
    const to = queryValue(query, "to");
    for (const [name, value] of [["from", from], ["to", to]]) {
        if (value && !isYmd(value)) throw httpError(400, `${name} must be a date in YYYY-MM-DD format`);
    }
    if (from && to && from > to) throw httpError(400, "from cannot be after to");
    return { from, to };
}

/**
 * @param {object} def       a REPORTS entry
 * @param {object} query     req.query
 * @param {object} context   { companyId, scopeIds } scopeIds: visible employee ids, null = everyone
 * @returns {{ rows: {text, params}, totals: {text, params}, limit, offset, applied }}
 */
export function buildReportQuery(def, query, { companyId, scopeIds = null }) {
    const params = [companyId];
    const bind = (value) => `$${params.push(value)}`;
    const where = [def.where];
    const applied = {};

    const { from, to } = readPeriod(query);
    const range = {};
    if (def.range) {
        range.from = bind(from);
        range.to = bind(to);
    } else if (def.date) {
        if (from) where.push(`${def.date} >= ${bind(from)}::date`);
        if (to) where.push(`${def.date} <= ${bind(to)}::date`);
    }
    if (def.range || def.date) Object.assign(applied, from && { from }, to && { to });

    for (const [name, [column, kind]] of Object.entries(def.filters)) {
        const raw = queryValue(query, name);
        if (raw === null) continue;
        const value = kind === "text" ? raw : readInteger(raw, name, kind === "id" ? 1 : 0);
        where.push(`${column} = ${bind(value)}`);
        applied[name] = value;
    }
    if (def.scope && scopeIds) where.push(`${def.scope} = ANY(${bind(scopeIds)}::int[])`);

    const source = `WITH report AS (${def.sql({ where: where.join(" AND "), ...range })})`;

    let searchSql = "";
    const search = queryValue(query, "search");
    if (search && def.search.length) {
        const term = bind(`%${search.replace(/[\\%_]/g, "\\$&")}%`);
        searchSql = ` WHERE (${def.search.map((c) => `report.${c}::text ILIKE ${term}`).join(" OR ")})`;
        applied.search = search;
    }

    let orderBy = def.order;
    const sortBy = queryValue(query, "sort_by");
    if (sortBy) {
        if (!def.columns.some((c) => c.key === sortBy)) throw httpError(400, `sort_by must be one of: ${def.columns.map((c) => c.key).join(", ")}`);
        const direction = (queryValue(query, "sort_order") ?? "asc").toLowerCase();
        if (!["asc", "desc"].includes(direction)) throw httpError(400, "sort_order must be asc or desc");
        orderBy = `report.${sortBy} ${direction.toUpperCase()} NULLS LAST, ${def.order}`;
    }

    // Dates leave the database as plain YYYY-MM-DD text, so no timezone can shift the day.
    const select = def.columns.map((c) => (c.type === "date" ? `to_char(report.${c.key}, 'YYYY-MM-DD') AS ${c.key}` : `report.${c.key}`));
    const sums = def.columns.filter((c) => c.sum).map((c) => `COALESCE(SUM(report.${c.key}), 0) AS ${c.key}`);
    const groups = def.totalsBy.map((c) => `report.${c}`);
    const { limit, offset } = paging(query);

    return {
        rows: {
            text: `${source} SELECT ${select.join(", ")} FROM report${searchSql} ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            params: [...params, limit, offset],
        },
        totals: {
            text: `${source} SELECT ${[...groups, "COUNT(*)::int AS record_count", ...sums].join(", ")} FROM report${searchSql}`
                + (groups.length ? ` GROUP BY ${groups.join(", ")} ORDER BY ${groups.join(", ")}` : ""),
            params,
        },
        limit, offset, applied,
    };
}

/** pg returns NUMERIC / BIGINT as strings; reports hand out real numbers. */
function toNumbers(rows, columns) {
    const keys = columns.filter((c) => NUMERIC.has(c.type)).map((c) => c.key);
    for (const row of rows) {
        for (const key of keys) if (row[key] !== null && row[key] !== undefined) row[key] = Number(row[key]);
    }
    return rows;
}

/** Runs a report. `withRows: false` returns the totals only (dashboard). */
export async function runReport(pool, def, query, context, { withRows = true } = {}) {
    const built = buildReportQuery(def, query, context);
    const [totals, rows] = await Promise.all([
        pool.query(built.totals.text, built.totals.params),
        withRows ? pool.query(built.rows.text, built.rows.params) : null,
    ]);
    const totalRecords = totals.rows.reduce((n, r) => n + r.record_count, 0);
    return {
        report: def.key,
        title: def.title,
        module: def.module,
        filters: built.applied,
        total_records: totalRecords,
        totals: totalRecords ? toNumbers(totals.rows, def.columns) : [],
        ...(withRows && {
            columns: def.columns.map(({ key, label, type }) => ({ key, label, type })),
            data: toNumbers(rows.rows, def.columns),
            limit: built.limit,
            offset: built.offset,
        }),
    };
}

/** What the catalogue tells a frontend about one report. */
export function describeReport(def) {
    return {
        report: def.key,
        title: def.title,
        description: def.description,
        url: `/api/reports/${def.key}`,
        filters: [...(def.date || def.range ? ["from", "to"] : []), ...Object.keys(def.filters), ...(def.search.length ? ["search"] : [])],
        columns: def.columns.map(({ key, label, type }) => ({ key, label, type })),
    };
}
