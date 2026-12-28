// controllers/publicMasterController.js
//
// PUBLIC (no login) reference masters, fetched from free online sources rather
// than from the company database:
//
//   country   -> countriesnow.space   (name, ISO2 code, dial code)
//   state     -> countriesnow.space   (?country=India)
//   city      -> countriesnow.space   (?country=India&state=Gujarat)
//   currency  -> openexchangerates.org names + open.er-api.com rates (?base=INR)
//   bank      -> Razorpay IFSC dataset (Indian banks) + IFSC lookup
//   uom       -> GST UQC codes        (no public API exists; official list kept in code)
//   tax-types -> GST rate slabs       (no public API exists; official list kept in code)
//
// Responses are cached in memory so the upstream services are not hit on every
// request. Rows use the same { value, label, ... } shape as /api/master/dropdown.

const TIMEOUT_MS = 15000;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const cache = new Map(); // key -> { expires, data }

async function cached(key, ttl, loader) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.data;
    const data = await loader();
    cache.set(key, { expires: Date.now() + ttl, data });
    return data;
}

/** Only for tests. */
export function clearPublicMasterCache() {
    cache.clear();
}

class UpstreamError extends Error {
    constructor(message, status = 502) {
        super(message);
        this.status = status;
    }
}

async function getJson(url) {
    let res;
    try {
        res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
    } catch (err) {
        throw new UpstreamError(`Online source unreachable (${new URL(url).host})`, err.name === "TimeoutError" ? 504 : 502);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new UpstreamError(`Online source failed (${new URL(url).host} answered ${res.status})`);
    return res.json();
}

function byLabel(a, b) {
    return String(a.label).localeCompare(String(b.label));
}

// ---------------------------------------------------------------------------
// Static lists (no free online source exists for these)
// ---------------------------------------------------------------------------

/** GST Unique Quantity Codes (UQC), as used on e-invoices / e-way bills. */
export const GST_UQC = [
    ["BAG", "Bags", "count"], ["BAL", "Bale", "count"], ["BDL", "Bundles", "count"], ["BKL", "Buckles", "count"],
    ["BOU", "Billion of Units", "count"], ["BOX", "Box", "count"], ["BTL", "Bottles", "count"], ["BUN", "Bunches", "count"],
    ["CAN", "Cans", "count"], ["CBM", "Cubic Meters", "volume"], ["CCM", "Cubic Centimeters", "volume"], ["CMS", "Centimeters", "length"],
    ["CTN", "Cartons", "count"], ["DOZ", "Dozens", "count"], ["DRM", "Drums", "count"], ["GGK", "Great Gross", "count"],
    ["GMS", "Grammes", "weight"], ["GRS", "Gross", "count"], ["GYD", "Gross Yards", "length"], ["KGS", "Kilograms", "weight"],
    ["KLR", "Kilolitre", "volume"], ["KME", "Kilometre", "length"], ["LTR", "Litres", "volume"], ["MLT", "Millilitre", "volume"],
    ["MTR", "Meters", "length"], ["MTS", "Metric Ton", "weight"], ["NOS", "Numbers", "count"], ["OTH", "Others", "other"],
    ["PAC", "Packs", "count"], ["PCS", "Pieces", "count"], ["PRS", "Pairs", "count"], ["QTL", "Quintal", "weight"],
    ["ROL", "Rolls", "count"], ["SET", "Sets", "count"], ["SQF", "Square Feet", "area"], ["SQM", "Square Meters", "area"],
    ["SQY", "Square Yards", "area"], ["TBS", "Tablets", "count"], ["TGM", "Ten Gross", "count"], ["THD", "Thousands", "count"],
    ["TON", "Tonnes", "weight"], ["TUB", "Tubes", "count"], ["UGS", "US Gallons", "volume"], ["UNT", "Units", "count"],
    ["YDS", "Yards", "length"],
].map(([unit_code, unit_name, unit_type]) => ({ value: unit_code, label: `${unit_name} (${unit_code})`, unit_code, unit_name, unit_type }));

/** GST rate slabs: intra-state supplies split into CGST + SGST, inter-state use IGST. */
const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28];
export const GST_TAX_TYPES = GST_RATES.flatMap((rate) => [
    { tax_name: `GST ${rate}%`, tax_percentage: rate, component: "GST" },
    { tax_name: `CGST ${rate / 2}%`, tax_percentage: rate / 2, component: "CGST", gst_slab: rate },
    { tax_name: `SGST ${rate / 2}%`, tax_percentage: rate / 2, component: "SGST", gst_slab: rate },
    { tax_name: `IGST ${rate}%`, tax_percentage: rate, component: "IGST", gst_slab: rate },
]).map((t) => ({ value: t.tax_name, label: t.tax_name, tax_type: "percentage", applicable_on: "both", gst_slab: t.tax_percentage, ...t }));

// ---------------------------------------------------------------------------
// Loaders, one per master. Each takes the query string and returns rows.
// ---------------------------------------------------------------------------

const COUNTRIES_NOW = "https://countriesnow.space/api/v0.1/countries";

function text(value, fallback = "") {
    return String(value ?? fallback).trim();
}

const loaders = {
    async country() {
        return cached("country", DAY, async () => {
            const body = await getJson(`${COUNTRIES_NOW}/codes`);
            if (!Array.isArray(body?.data)) throw new UpstreamError("Unexpected country data from online source");
            return body.data
                .map((c) => ({ value: c.code, label: c.name, country_name: c.name, country_code: c.code, phone_code: c.dial_code }))
                .sort(byLabel);
        });
    },

    async state(query) {
        const country = text(query.country, "India");
        return cached(`state:${country.toLowerCase()}`, DAY, async () => {
            const body = await getJson(`${COUNTRIES_NOW}/states/q?country=${encodeURIComponent(country)}`);
            if (!body || body.error || !Array.isArray(body.data?.states)) {
                throw new UpstreamError(`No states found for country "${country}"`, 404);
            }
            return body.data.states
                .map((s) => ({ value: s.state_code || s.name, label: s.name, state_name: s.name, state_code: s.state_code, country_name: body.data.name, country_code: body.data.iso2 }))
                .sort(byLabel);
        });
    },

    async city(query) {
        const country = text(query.country, "India");
        const state = text(query.state);
        if (!state) throw new UpstreamError("Query parameter 'state' is required, e.g. ?state=Gujarat", 400);
        return cached(`city:${country.toLowerCase()}:${state.toLowerCase()}`, DAY, async () => {
            const body = await getJson(`${COUNTRIES_NOW}/state/cities/q?country=${encodeURIComponent(country)}&state=${encodeURIComponent(state)}`);
            if (!body || body.error || !Array.isArray(body.data)) {
                throw new UpstreamError(`No cities found for state "${state}" in "${country}"`, 404);
            }
            return [...new Set(body.data)]
                .map((name) => ({ value: name, label: name, city_name: name, state_name: state, country_name: country }))
                .sort(byLabel);
        });
    },

    async currency(query) {
        const base = text(query.base, "INR").toUpperCase();
        const [names, rates] = await Promise.all([
            cached("currency:names", DAY, async () => {
                const body = await getJson("https://openexchangerates.org/api/currencies.json");
                if (!body || typeof body !== "object") throw new UpstreamError("Unexpected currency data from online source");
                return body;
            }),
            cached(`currency:rates:${base}`, HOUR, async () => {
                const body = await getJson(`https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`);
                if (!body || body.result !== "success") throw new UpstreamError(`Unknown base currency "${base}"`, 400);
                return { rates: body.rates, updated_at: body.time_last_update_utc };
            }),
        ]);
        return Object.entries(names)
            .map(([code, name]) => ({
                value: code,
                label: `${name} (${code})`,
                currency_code: code,
                currency_name: name,
                exchange_rate: rates.rates[code] ?? null, // units of this currency per 1 base
                base_currency: base,
                is_base_currency: code === base,
                rates_updated_at: rates.updated_at,
            }))
            .sort(byLabel);
    },

    async bank() {
        return cached("bank", DAY, async () => {
            const body = await getJson("https://raw.githubusercontent.com/razorpay/ifsc/master/src/banknames.json");
            if (!body || typeof body !== "object") throw new UpstreamError("Unexpected bank data from online source");
            return Object.entries(body)
                .map(([code, name]) => ({ value: code, label: name, bank_code: code, bank_name: name }))
                .sort(byLabel);
        });
    },

    async uom() {
        return GST_UQC;
    },

    async "tax-types"(query) {
        const component = text(query.component).toUpperCase();
        return component ? GST_TAX_TYPES.filter((t) => t.component === component) : GST_TAX_TYPES;
    },
};

export const PUBLIC_MASTERS = Object.keys(loaders);

/** Optional ?search= narrows any list by label (case-insensitive). */
export function applySearch(rows, search) {
    const term = text(search).toLowerCase();
    return term ? rows.filter((r) => String(r.label).toLowerCase().includes(term)) : rows;
}

function sendError(res, err, context) {
    const status = err instanceof UpstreamError ? err.status : 500;
    if (status >= 500) console.error(`[publicMaster:${context}]`, err);
    return res.status(status).json({ error: status === 500 ? "Failed to fetch data" : err.message });
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/** GET /api/public/masters/:master */
export async function fetchPublicMaster(req, res) {
    const { master } = req.params;
    if (!Object.hasOwn(loaders, master)) {
        return res.status(404).json({ error: `Unknown master: ${master}`, available: PUBLIC_MASTERS });
    }
    try {
        const rows = applySearch(await loaders[master](req.query), req.query.search);
        return res.status(200).json({ message: `fetch ${master}`, master, count: rows.length, data: rows });
    } catch (err) {
        return sendError(res, err, master);
    }
}

/** GET /api/public/masters?masters=country,currency — several lists in one call (state/city need their own call). */
export async function fetchAllPublicMasters(req, res) {
    const requested = text(req.query.masters).split(",").map((m) => m.trim()).filter(Boolean);
    const keys = requested.length ? requested : PUBLIC_MASTERS.filter((m) => m !== "city");
    const unknown = keys.filter((m) => !Object.hasOwn(loaders, m));
    if (unknown.length) {
        return res.status(404).json({ error: `Unknown master: ${unknown.join(", ")}`, available: PUBLIC_MASTERS });
    }
    const results = await Promise.allSettled(keys.map((key) => loaders[key](req.query)));
    const data = {};
    const errors = {};
    keys.forEach((key, i) => {
        if (results[i].status === "fulfilled") data[key] = results[i].value;
        else errors[key] = results[i].reason instanceof UpstreamError ? results[i].reason.message : "Failed to fetch data";
    });
    const body = { message: "fetch public masters", data };
    if (Object.keys(errors).length) body.errors = errors; // one source being down doesn't fail the rest
    return res.status(200).json(body);
}

/** GET /api/public/masters/bank/ifsc/:ifsc — bank + branch details for an IFSC code (Razorpay). */
export async function fetchBankByIfsc(req, res) {
    const ifsc = text(req.params.ifsc).toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return res.status(400).json({ error: "Invalid IFSC code" });
    try {
        const data = await cached(`ifsc:${ifsc}`, DAY, () => getJson(`https://ifsc.razorpay.com/${ifsc}`));
        if (!data) return res.status(404).json({ error: `IFSC ${ifsc} not found` });
        return res.status(200).json({
            message: "fetch bank by ifsc",
            data: {
                ifsc: data.IFSC, bank_name: data.BANK, bank_code: data.BANKCODE, branch: data.BRANCH,
                address: data.ADDRESS, city: data.CITY, district: data.DISTRICT, state: data.STATE,
                micr: data.MICR || null, swift: data.SWIFT || null,
                neft: data.NEFT, rtgs: data.RTGS, imps: data.IMPS, upi: data.UPI,
            },
        });
    } catch (err) {
        return sendError(res, err, "ifsc");
    }
}
