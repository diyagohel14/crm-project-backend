// controllers/masterDropdownController.js
//
// Lightweight lookup lists for every master, served WITHOUT a permission check
// (login is still required). Forms need them to open their dropdowns, and table
// views need them to show a name instead of a raw id, even for users who were
// not given "<master>:view". Only display-safe columns are returned here; the
// full records stay behind the permission-protected master routes.
import { getCompanyPool } from "../config/companyPoolManager.js";

/**
 * key        -> URL segment: GET /api/master/dropdown/:master
 * table      -> source table
 * id / name  -> primary key and display column (also returned as `value` / `label`)
 * columns    -> extra display-safe columns
 * hasStatus  -> table has an active/inactive status column
 * companyScoped -> rows carry company_id (filter on the caller's company, as the list APIs do)
 * softDelete -> table has is_deleted (default true; lead_sources / industries have none)
 * filters    -> query-string params allowed to narrow the list (e.g. states of one country)
 */
export const MASTER_DROPDOWNS = {
    country: { table: "country_mst", id: "country_id", name: "country_name", columns: ["country_code", "phone_code"], hasStatus: true },
    state: { table: "state_mst", id: "state_id", name: "state_name", columns: ["state_code", "country_id"], hasStatus: true, filters: ["country_id"] },
    city: { table: "city_mst", id: "city_id", name: "city_name", columns: ["state_id", "pincode"], hasStatus: true, filters: ["state_id"] },
    currency: { table: "currency_mst", id: "currency_id", name: "currency_name", columns: ["currency_code", "symbol", "exchange_rate", "is_base_currency"], hasStatus: true },
    "tax-types": { table: "tax_types", id: "tax_id", name: "tax_name", columns: ["tax_percentage", "tax_type", "applicable_on"], hasStatus: true, filters: ["applicable_on"] },
    units: { table: "units_of_measure", id: "unit_id", name: "unit_name", columns: ["unit_code", "unit_type"], hasStatus: true },
    "financial-years": { table: "financial_years", id: "financial_year_id", name: "fy_name", columns: ["start_date", "end_date", "is_current"], hasStatus: true, orderBy: "start_date DESC" },
    "payment-terms": { table: "payment_terms", id: "payment_term_id", name: "term_name", columns: ["days"], hasStatus: true, companyScoped: true },
    bank: { table: "bank_mst", id: "bank_id", name: "bank_name", columns: [], hasStatus: true },
    "cr-dr-reason": { table: "cr_dr_reason_mst", id: "reason_id", name: "reason_name", columns: ["form_type"], hasStatus: true, companyScoped: true, filters: ["form_type"] },
    "chart-of-accounts": { table: "chart_of_accounts", id: "account_id", name: "account_name", columns: ["account_code", "account_type", "parent_account_id"], hasStatus: true, filters: ["account_type", "parent_account_id"] },
    departments: { table: "departments", id: "department_id", name: "department_name", columns: [], hasStatus: false, companyScoped: true },
    branch: { table: "branch_mst", id: "branch_id", name: "branch_name", columns: ["branch_code", "city_id"], hasStatus: true, filters: ["city_id"] },
    designations: { table: "designations", id: "designation_id", name: "designation_name", columns: ["department_id"], hasStatus: true, filters: ["department_id"] },
    shifts: { table: "shift_master", id: "shift_id", name: "shift_name", columns: ["start_time", "end_time"], hasStatus: true },
    holidays: { table: "holiday_master", id: "holiday_id", name: "holiday_name", columns: ["holiday_date", "branch_id"], hasStatus: true, filters: ["branch_id"], orderBy: "holiday_date" },
    "cost-centers": { table: "cost_centers", id: "cost_center_id", name: "cost_center_name", columns: ["department_id"], hasStatus: true, filters: ["department_id"] },
    "document-types": { table: "document_type", id: "doc_type_id", name: "document_type_name", columns: [], hasStatus: false, companyScoped: true },
    "document-series": { table: "document_series", id: "sequence_id", name: "prefix", columns: ["postfix", "document_type_id", "financial_year_id", "padding_length"], hasStatus: true, companyScoped: true, filters: ["document_type_id", "financial_year_id"] },

    // Masters that live in other modules (items, CRM, manpower)
    "item-types": { table: "item_type", id: "item_type_id", name: "item_type_name", columns: [], hasStatus: true, companyScoped: true },
    "item-categories": { table: "item_categories", id: "category_id", name: "category_name", columns: ["parent_category_id"], hasStatus: true, companyScoped: true, filters: ["parent_category_id"] },
    "lead-sources": { table: "lead_sources", id: "lead_source_id", name: "source_name", columns: [], hasStatus: true, softDelete: false },
    industries: { table: "industries", id: "industry_id", name: "industry_name", columns: [], hasStatus: true, softDelete: false },
    "labour-trades": { table: "labour_trade_mst", id: "trade_id", name: "trade_name", columns: [], hasStatus: true },
};

function isTruthyFlag(value) {
    return ["true", "1", "yes"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * Builds the SELECT for one master. Every identifier comes from MASTER_DROPDOWNS,
 * never from the request; request values only ever travel as bind parameters.
 *
 * Query string:
 *   include_inactive=true -> also return inactive rows (for table views, so a record
 *                            that points at a since-deactivated master still shows its name)
 *   <filter>=<value>      -> any key listed in the master's `filters`
 */
export function buildDropdownQuery(masterKey, query = {}, companyId) {
    const config = MASTER_DROPDOWNS[masterKey];
    if (!config) return null;

    const selectColumns = [
        `${config.id} AS value`,
        `${config.name} AS label`,
        config.id,
        config.name,
        ...config.columns,
        ...(config.hasStatus ? ["status"] : []),
    ];
    const where = config.softDelete === false ? ["TRUE"] : ["is_deleted = FALSE"];
    const params = [];

    if (config.hasStatus && !isTruthyFlag(query.include_inactive)) where.push("status = 'active'");
    if (config.companyScoped) {
        params.push(companyId);
        where.push(`company_id = $${params.length}`);
    }
    for (const filter of config.filters ?? []) {
        const value = query[filter];
        if (value === undefined || value === null || String(value).trim() === "") continue;
        params.push(String(value).trim());
        where.push(`${filter} = $${params.length}`);
    }

    const text = `SELECT ${selectColumns.join(", ")} FROM ${config.table} WHERE ${where.join(" AND ")} ORDER BY ${config.orderBy ?? `${config.name} ASC`}`;
    return { text, params };
}

/** GET /api/master/dropdown/:master — requireAuth only, no permission check. */
export async function fetchMasterDropdown(req, res) {
    const { master } = req.params;
    if (!Object.hasOwn(MASTER_DROPDOWNS, master)) {
        return res.status(404).json({ error: `Unknown master: ${master}`, available: Object.keys(MASTER_DROPDOWNS) });
    }
    try {
        const { companyId } = req.user;
        const companyPool = await getCompanyPool(companyId);
        const { text, params } = buildDropdownQuery(master, req.query, companyId);
        const result = await companyPool.query(text, params);
        return res.status(200).json({ message: `fetch ${master} dropdown`, master, data: result.rows });
    } catch (err) {
        // 22P02: a filter value of the wrong type, e.g. ?country_id=abc
        if (err.code === "22P02") return res.status(400).json({ error: "Invalid filter value", details: err.message });
        console.error("[fetchMasterDropdown]", master, err);
        return res.status(500).json({ error: `Failed to fetch ${master} dropdown`, details: err.message });
    }
}

/** GET /api/master/dropdown — every master in one call, handy for resolving ids in table views. */
export async function fetchAllMasterDropdowns(req, res) {
    try {
        const { companyId } = req.user;
        const companyPool = await getCompanyPool(companyId);
        const requested = String(req.query.masters ?? "").split(",").map((m) => m.trim()).filter(Boolean);
        const unknown = requested.filter((m) => !Object.hasOwn(MASTER_DROPDOWNS, m));
        if (unknown.length) {
            return res.status(404).json({ error: `Unknown master: ${unknown.join(", ")}`, available: Object.keys(MASTER_DROPDOWNS) });
        }
        const keys = requested.length ? requested : Object.keys(MASTER_DROPDOWNS);
        // Filters belong to a single list; here only include_inactive applies.
        const query = { include_inactive: req.query.include_inactive };
        const results = await Promise.all(keys.map((key) => {
            const { text, params } = buildDropdownQuery(key, query, companyId);
            return companyPool.query(text, params);
        }));
        const data = Object.fromEntries(keys.map((key, i) => [key, results[i].rows]));
        return res.status(200).json({ message: "fetch master dropdowns", data });
    } catch (err) {
        console.error("[fetchAllMasterDropdowns]", err);
        return res.status(500).json({ error: "Failed to fetch master dropdowns", details: err.message });
    }
}
