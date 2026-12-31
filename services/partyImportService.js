// services/partyImportService.js
//
// Excel export and bulk import (.xlsx or .csv) of customers or vendors: one file holds one type,
// given by the endpoint. One row = one party with, optionally, one address and one contact person.
// Like the item import, the sheet uses names (City, State, Currency code...) instead of database
// ids. Everything here is pure (no database access):
//   parsePartyFile()       file buffer -> { presentKeys, rows }      (structure errors throw 400)
//   validatePartyRows()    rows + masters -> { creates, errors }
//   buildPartyTemplate()   masters -> empty .xlsx with dropdowns + instructions
//   buildPartyExport()     parties -> .xlsx with the import's columns plus the party code

import ExcelJS from "exceljs";
import {
  INSTRUCTIONS_SHEET_NAME, LISTS_SHEET_NAME, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_ROWS,
  isBlank, normalizeName, parseImportFile, parseNumber, roundTo,
} from "./itemImportExportService.js";

const PHONE = { pattern: /^[0-9+()\-\s.,/]+$/, patternMessage: "may contain only digits, spaces and + - ( ) . , / (format the column as Text in Excel)" };
const EMAIL = { pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, patternMessage: "is not a valid email address" };
const MAX_AMOUNT = 1e18 - 1; // DECIMAL(20,2)

/**
 * One entry per sheet column, in sheet order.
 *   group   party | address | contact - which table the value belongs to
 *   type    text | choice | lookup | number
 */
export const PARTY_COLUMNS = [
  { header: "Party Name", key: "party_name", group: "party", type: "text", required: true, maxLength: 200, width: 32 },
  { header: "Phone", key: "phone", group: "party", type: "text", maxLength: 20, ...PHONE, width: 16 },
  { header: "Email", key: "email", group: "party", type: "text", maxLength: 150, ...EMAIL, width: 26 },
  { header: "GST No", key: "gst_no", group: "party", type: "text", maxLength: 100, width: 20 },
  { header: "PAN No", key: "pan_no", group: "party", type: "text", maxLength: 100, width: 14 },
  { header: "Website", key: "website", group: "party", type: "text", maxLength: 100, width: 24 },
  { header: "Currency", key: "currency_id", group: "party", type: "lookup", lookup: "currencies", width: 12, note: "Currency code (e.g. INR) or name." },
  { header: "Opening Balance", key: "opening_balance", group: "party", type: "number", width: 16, note: "Blank = 0. May be negative." },
  { header: "Notes", key: "notes", group: "party", type: "text", multiline: true, width: 30 },
  { header: "Address Type", key: "address_type", group: "address", type: "choice", choices: ["Billing", "Shipping", "Both"], width: 13,
    note: "Blank = Both (billing and shipping)." },
  { header: "Address Label", key: "address_label", group: "address", type: "text", maxLength: 50, width: 18, note: "For example Head Office." },
  { header: "Attention To", key: "attention_to", group: "address", type: "text", maxLength: 100, width: 20 },
  { header: "Address Phone", key: "address_phone", group: "address", type: "text", maxLength: 20, ...PHONE, width: 16 },
  { header: "Address GST No", key: "address_gst_no", group: "address", type: "text", maxLength: 100, width: 20,
    note: "If blank, a Billing or Both address uses the party's GST No." },
  { header: "Address Line 1", key: "address_line1", group: "address", type: "text", maxLength: 255, width: 32 },
  { header: "Address Line 2", key: "address_line2", group: "address", type: "text", maxLength: 255, width: 32 },
  // Country before State before City: each is looked up inside the one before it.
  { header: "Country", key: "country_id", group: "address", type: "lookup", lookup: "countries", width: 16,
    note: "Country name or code. If blank it is taken from the State." },
  { header: "State", key: "state_id", group: "address", type: "lookup", lookup: "states", parent: "country_id", width: 18,
    note: "State name or code. If blank it is taken from the City." },
  { header: "City", key: "city_id", group: "address", type: "lookup", lookup: "cities", parent: "state_id", width: 18 },
  { header: "Pincode", key: "pincode", group: "address", type: "text", maxLength: 10, pattern: /^[A-Za-z0-9 -]+$/,
    patternMessage: "may contain only letters, digits, spaces and -", width: 10 },
  { header: "Contact Name", key: "contact_name", group: "contact", type: "text", maxLength: 200, width: 24,
    note: "If blank but a contact phone or email is given, the party name is used." },
  { header: "Contact Phone", key: "contact_phone", group: "contact", type: "text", maxLength: 20, ...PHONE, width: 16 },
  { header: "Contact Email", key: "contact_email", group: "contact", type: "text", maxLength: 150, ...EMAIL, width: 26 },
];

const PARTIES_SHEET_NAME = "Parties";
const LOOKUPS = {
  currencies: { label: "Currency", id: "currency_id", names: ["currency_code", "currency_name"] },
  countries: { label: "Country", id: "country_id", names: ["country_name", "country_code"] },
  states: { label: "State", id: "state_id", names: ["state_name", "state_code"], parentId: "country_id", parentLabel: "Country" },
  cities: { label: "City", id: "city_id", names: ["city_name"], parentId: "state_id", parentLabel: "State" },
};
const isActive = (row) => (row.status ?? "active") === "active";
const isFormulaError = (raw) => raw !== null && typeof raw === "object" && "error" in raw;

/**
 * Reads the uploaded file.
 * @param {"CUSTOMER"|"VENDOR"} options.partyType  only names the rows in error messages
 */
export async function parsePartyFile(buffer, { fileName = "", partyType }) {
  return parseImportFile(buffer, { columns: PARTY_COLUMNS, sheetName: PARTIES_SHEET_NAME, rowLabel: partyType.toLowerCase() }, { fileName });
}

/** masters: { currencies, countries, states, cities } as database rows -> name/code lookup maps. */
function buildLookupMaps(masters) {
  return Object.fromEntries(Object.entries(LOOKUPS).map(([lookup, { names }]) => {
    const map = new Map();
    for (const row of masters[lookup] ?? []) {
      for (const key of new Set(names.map((n) => normalizeName(row[n])).filter(Boolean))) {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(row);
      }
    }
    return [lookup, map];
  }));
}

function resolveLookup(lookup, text, maps, parentId) {
  const { label, parentLabel, parentId: parentColumn } = LOOKUPS[lookup];
  const found = maps[lookup].get(normalizeName(text)) ?? [];
  if (found.length === 0) return { error: `${label} '${text}' was not found in the master` };
  const inParent = parentId ? found.filter((r) => Number(r[parentColumn]) === parentId) : found;
  if (inParent.length === 0) return { error: `${label} '${text}' does not belong to the selected ${parentLabel}` };
  const active = inParent.filter(isActive);
  if (active.length === 0) return { error: `${label} '${text}' is inactive` };
  if (active.length > 1) return { error: `${label} '${text}' matches more than one record; make the name unique in the master` };
  return { row: active[0] };
}

/** Returns { value } or { error } for one non-blank, non-lookup cell. */
function readCell(col, raw) {
  if (col.type === "number") {
    const n = parseNumber(raw);
    if (!Number.isFinite(n)) return { error: `must be a number (got '${String(raw).trim()}')` };
    if (Math.abs(n) > MAX_AMOUNT) return { error: "is too large" };
    return { value: n < 0 ? -roundTo(-n, 2) : roundTo(n, 2) };
  }
  if (col.type === "choice") {
    const choice = col.choices.find((c) => normalizeName(c) === normalizeName(raw));
    return choice ? { value: choice } : { error: `must be one of: ${col.choices.join(", ")}` };
  }
  const text = raw instanceof Date ? raw.toISOString().slice(0, 10)
    : col.multiline ? String(raw).trim() : String(raw).trim().replace(/\s+/g, " ");
  if (col.maxLength && text.length > col.maxLength) return { error: `must be at most ${col.maxLength} characters` };
  if (col.pattern && !col.pattern.test(text)) return { error: col.patternMessage };
  return { value: text };
}

const normalizeGst = (v) => String(v ?? "").replace(/\s/g, "").toUpperCase();

/**
 * Parties with the same name are the same party unless both have a GST number and they differ:
 * one company registered in several states has the same name under different GST numbers.
 */
function isSameParty(a, b) {
  const [gstA, gstB] = [normalizeGst(a.gst_no), normalizeGst(b.gst_no)];
  return !gstA || !gstB || gstA === gstB;
}

/**
 * @param {Array<{rowNumber:number, values:object}>} rows  from parsePartyFile
 * @param {object} masters   { currencies, countries, states, cities, parties } as database rows;
 *                           parties = the existing ones a new row must not duplicate
 * @returns {{ creates: Array<{rowNumber, party, address, contact}>, errors: Array<{row, column, message}> }}
 */
export function validatePartyRows(rows, masters) {
  const maps = buildLookupMaps(masters);
  const stateById = new Map((masters.states ?? []).map((s) => [Number(s.state_id), s]));
  const existingByName = new Map();
  const inFileByName = new Map();
  const addTo = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));
  for (const p of masters.parties ?? []) addTo(existingByName, normalizeName(p.party_name), p);

  const [nameColumn] = PARTY_COLUMNS;
  const creates = [];
  const errors = [];

  for (const { rowNumber, values } of rows) {
    const rowErrors = [];
    const failed = new Set(); // keys of the columns that already have an error
    const fail = (col, message) => {
      failed.add(col.key);
      rowErrors.push({ row: rowNumber, column: col.header, message });
    };
    const v = Object.fromEntries(PARTY_COLUMNS.map((c) => [c.key, null]));

    for (const col of PARTY_COLUMNS) {
      const raw = values[col.key];
      if (isFormulaError(raw)) { fail(col, `contains a formula error (${raw.error})`); continue; }
      if (isBlank(raw)) {
        if (col.required) fail(col, "is required");
        continue;
      }
      if (col.type !== "lookup") {
        const cell = readCell(col, raw);
        if (cell.error) fail(col, cell.error);
        else v[col.key] = cell.value;
        continue;
      }

      // An invalid Country / State is already reported; what is inside it cannot be checked.
      if (col.parent && failed.has(col.parent)) { failed.add(col.key); continue; }
      const text = String(raw).trim();
      const { row, error } = resolveLookup(col.lookup, text, maps, col.parent ? v[col.parent] : null);
      if (error) { fail(col, error); continue; }
      v[col.key] = Number(row[LOOKUPS[col.lookup].id]);

      // A state brings its country with it, a city its state and country.
      const state = col.key === "state_id" ? row : col.key === "city_id" ? stateById.get(Number(row.state_id)) : null;
      if (state) {
        const countryId = state.country_id === null ? null : Number(state.country_id);
        if (v.country_id && countryId && countryId !== v.country_id) {
          fail(col, `${LOOKUPS[col.lookup].label} '${text}' does not belong to the selected Country`);
          continue;
        }
        v.state_id = Number(state.state_id);
        v.country_id ??= countryId;
      }
    }

    if (v.party_name) {
      const candidate = { gst_no: v.gst_no, rowNumber };
      const nameKey = normalizeName(v.party_name);
      const repeated = (inFileByName.get(nameKey) ?? []).find((p) => isSameParty(p, candidate));
      if (repeated) fail(nameColumn, `'${v.party_name}' is repeated in the file (first used on row ${repeated.rowNumber})`);
      const existing = (existingByName.get(nameKey) ?? []).find((p) => isSameParty(p, candidate));
      if (existing) fail(nameColumn, `'${v.party_name}' already exists (code ${existing.party_code ?? existing.party_id})`);
      addTo(inFileByName, nameKey, candidate);
    }

    if (rowErrors.length) { errors.push(...rowErrors); continue; }

    // An Address Type on its own is not an address.
    const hasAddress = PARTY_COLUMNS.some((c) => c.group === "address" && c.key !== "address_type" && v[c.key] !== null);
    const hasContact = PARTY_COLUMNS.some((c) => c.group === "contact" && v[c.key] !== null);
    creates.push({
      rowNumber,
      party: {
        party_name: v.party_name, email: v.email, phone: v.phone, gst_no: v.gst_no, pan_no: v.pan_no,
        website: v.website, notes: v.notes, opening_balance: v.opening_balance ?? 0, currency_id: v.currency_id,
      },
      address: hasAddress ? {
        address_type: (v.address_type ?? "both").toLowerCase(), address_label: v.address_label, attention_to: v.attention_to,
        phone: v.address_phone, gst_no: v.address_gst_no, address_line1: v.address_line1, address_line2: v.address_line2,
        city_id: v.city_id, state_id: v.state_id, country_id: v.country_id, pincode: v.pincode,
      } : null,
      contact: hasContact ? { name: v.contact_name ?? v.party_name, email: v.contact_email, phone: v.contact_phone } : null,
    });
  }
  return { creates, errors };
}

/** Adds a sheet with the styled header row used by the template and the export. */
function addPartySheet(workbook, name, columns) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = columns.map((c) => ({
    header: c.required ? `${c.header} *` : c.header, key: c.key, width: c.width,
    // Text format keeps leading zeros and stops Excel turning long phone numbers into 9.87E+09.
    style: c.type === "text" ? { numFmt: "@" } : {},
  }));
  columns.forEach((c, i) => {
    const cell = sheet.getRow(1).getCell(i + 1);
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? "FFB4382F" : "FF2F5597" } };
    if (c.note) cell.note = c.note;
  });
  return sheet;
}

const CODE_COLUMN = { header: "Party Code", key: "party_code", type: "text", width: 16 };
const exportValue = (col, value) => {
  if (isBlank(value)) return null;
  if (col.type === "number") return Number(value);
  if (col.type === "choice") return col.choices.find((c) => normalizeName(c) === normalizeName(value)) ?? value;
  return value;
};

/**
 * .xlsx of existing parties, one row each, with the first address and contact person. The
 * remaining ones of parties that have several go to their own sheets, so nothing is left out.
 *
 * @param {Array<object>} parties  keyed like PARTY_COLUMNS, lookup columns holding the name to show,
 *                                 plus party_code, addresses[] and contacts[] (first = main)
 */
export async function buildPartyExport({ parties }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ERP-CRM";
  const toRow = (columns, values) => Object.fromEntries(columns.map((c) => [c.key, exportValue(c, values[c.key])]));

  const columns = [CODE_COLUMN, ...PARTY_COLUMNS.map((c) => ({ ...c, required: false, note: undefined }))];
  const sheet = addPartySheet(workbook, PARTIES_SHEET_NAME, columns);
  for (const p of parties) sheet.addRow(toRow(columns, { ...p, ...p.addresses[0], ...p.contacts[0] }));

  for (const [name, group, list] of [["Other Addresses", "address", "addresses"], ["Other Contacts", "contact", "contacts"]]) {
    const extra = parties.flatMap((p) => p[list].slice(1).map((entry) => ({ party_code: p.party_code, party_name: p.party_name, ...entry })));
    if (!extra.length) continue;
    const extraColumns = columns.filter((c) => c.key === "party_code" || c.key === "party_name" || c.group === group);
    const extraSheet = addPartySheet(workbook, name, extraColumns);
    for (const entry of extra) extraSheet.addRow(toRow(extraColumns, entry));
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** Empty .xlsx to fill in (the same for customers and vendors). */
export async function buildPartyTemplate({ masters }) {
  const columns = PARTY_COLUMNS;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ERP-CRM";

  const sheet = addPartySheet(workbook, PARTIES_SHEET_NAME, columns);

  // Dropdowns only suggest values; the import validates every cell anyway.
  const lists = workbook.addWorksheet(LISTS_SHEET_NAME);
  let listIndex = 0;
  columns.forEach((c, i) => {
    const values = c.choices
      ?? (c.lookup && (masters[c.lookup] ?? []).filter(isActive).map((r) => LOOKUPS[c.lookup].names.map((n) => r[n]).find((n) => !isBlank(n))));
    if (!values?.length) return;
    const listColumn = lists.getColumn(++listIndex);
    listColumn.width = 22;
    listColumn.values = [c.header, ...values];
    lists.getRow(1).getCell(listIndex).font = { bold: true };
    const letter = sheet.getColumn(i + 1).letter;
    sheet.dataValidations.add(`${letter}2:${letter}${MAX_IMPORT_ROWS + 1}`, {
      type: "list", allowBlank: !c.required, formulae: [`${LISTS_SHEET_NAME}!$${listColumn.letter}$2:$${listColumn.letter}$${values.length + 1}`],
      showErrorMessage: true, errorStyle: "warning", errorTitle: c.header, error: `Pick a ${c.header} from the list.`,
    });
  });

  const help = workbook.addWorksheet(INSTRUCTIONS_SHEET_NAME);
  help.columns = [{ header: "Column", width: 20 }, { header: "Required", width: 10 }, { header: "How to fill it", width: 100 }];
  help.getRow(1).font = { bold: true };
  for (const c of columns) {
    const rule = c.choices ? `One of: ${c.choices.join(", ")}.`
      : c.type === "lookup" ? `Must match a value in the ${LISTS_SHEET_NAME} sheet.`
      : c.type === "number" ? "Number, up to 2 decimals."
      : c.maxLength ? `Text, at most ${c.maxLength} characters.` : "Text.";
    help.addRow([c.header, c.required ? "Yes" : "No", [c.note, rule].filter(Boolean).join(" ")]);
  }
  help.addRow([]);
  help.addRow(["Limits", "", `Upload as .xlsx, or save the ${PARTIES_SHEET_NAME} sheet as "CSV UTF-8 (Comma delimited)". At most ${MAX_IMPORT_ROWS} rows and ${MAX_IMPORT_FILE_BYTES / 1024 / 1024} MB per file.`]);
  help.addRow(["Codes", "", "Customer and vendor codes are generated automatically."]);
  help.addRow(["Duplicates", "", "A name may be used only once, unless the rows have different GST numbers. Existing parties are never changed."]);
  help.addRow(["Errors", "", "Every error is listed with its row number. Unless you choose to skip invalid rows, nothing is imported when any row has an error."]);

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
