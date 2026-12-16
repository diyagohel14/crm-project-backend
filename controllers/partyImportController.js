// controllers/partyImportController.js
//
// Bulk import of customers and vendors from .xlsx or .csv (multipart field "file").
//   POST /api/party/customers/import    customers
//   POST /api/party/vendors/import      vendors
//        ?dryRun=true      validate only, save nothing (preview)
//        ?skipInvalid=true save the valid rows, report the invalid ones
//        default           all or nothing: any invalid row -> 422 and nothing is saved
//   GET  <same path>/template           empty .xlsx with dropdowns + instructions
//
// Excel export, same columns as the import plus the party code:
//   GET  /api/party/customers/export    customers (including parties that are both)
//   GET  /api/party/vendors/export      vendors (including parties that are both)
//        ?status=active|inactive|blacklisted   only that status (default: all)
//
// The import only creates parties. Validation lives in services/partyImportService.js.

import { getCompanyPool } from "../config/companyPoolManager.js";
import { logAudit } from "../services/authService.js";
import { getNextSeriesBatch } from "../services/seriesService.js";
import { matchingPartyTypes, resolvePartySeriesDocumentType } from "../services/partyService.js";
import { getRequestInfo } from "../utils/crypto.js";
import { buildPartyExport, buildPartyTemplate, parsePartyFile, validatePartyRows } from "../services/partyImportService.js";

const WRITE_CHUNK = 500;          // rows per INSERT statement
const MAX_ERRORS_RETURNED = 1000; // keep the response a sane size for very bad files

const PARTY_FIELDS = {
  party_type: "text", party_code: "text", party_name: "text", email: "text", phone: "text", gst_no: "text", pan_no: "text",
  website: "text", notes: "text", opening_balance: "numeric", currency_id: "integer", financial_year_id: "integer",
};
const ADDRESS_FIELDS = {
  party_id: "integer", address_type: "text", address_label: "text", attention_to: "text", phone: "text", address_line1: "text",
  address_line2: "text", city_id: "integer", state_id: "integer", country_id: "integer", pincode: "text",
};
const CONTACT_FIELDS = { party_id: "integer", name: "text", email: "text", phone: "text" };

const isTrue = (v) => ["true", "1", "yes"].includes(String(v ?? "").trim().toLowerCase());

// Sequential on purpose: `db` may be a single transaction client, which must not run queries concurrently.
async function loadMasters(db) {
  const currencies = await db.query(`SELECT currency_id, currency_code, currency_name, status FROM currency_mst WHERE is_deleted = FALSE ORDER BY currency_name`);
  const countries = await db.query(`SELECT country_id, country_name, country_code, status FROM country_mst WHERE is_deleted = FALSE ORDER BY country_name`);
  const states = await db.query(`SELECT state_id, state_name, state_code, country_id, status FROM state_mst WHERE is_deleted = FALSE ORDER BY state_name`);
  const cities = await db.query(`SELECT city_id, city_name, state_id, status FROM city_mst WHERE is_deleted = FALSE ORDER BY city_name`);
  return { currencies: currencies.rows, countries: countries.rows, states: states.rows, cities: cities.rows };
}

/** Inserts `records` in chunks; `fields` maps each written column to its SQL type. */
async function bulkInsert(client, table, fields, records, { userId, companyId }, returning) {
  const columns = Object.keys(fields);
  const inserted = [];
  for (let i = 0; i < records.length; i += WRITE_CHUNK) {
    const result = await client.query(
      `INSERT INTO ${table} (${columns.join(", ")}, user_id, company_id)
       SELECT ${columns.map((c) => `r.${c}`).join(", ")}, $2, $3
         FROM json_to_recordset($1::json) AS r(${columns.map((c) => `${c} ${fields[c]}`).join(", ")})
       RETURNING ${returning}`,
      [JSON.stringify(records.slice(i, i + WRITE_CHUNK)), userId, companyId]
    );
    inserted.push(...result.rows);
  }
  return inserted;
}

/** Saves the validated rows with generated codes; returns the created parties in file order. */
async function insertParties(client, companyPool, creates, { partyType, userId, companyId, financialYearId }) {
  // Same number series as the manual customer / vendor forms.
  const documentTypeId = resolvePartySeriesDocumentType(partyType);
  const codes = await getNextSeriesBatch(companyPool, { documentTypeId, companyId, userId, financialYearId, client }, creates.length);
  const rowByCode = new Map(creates.map((row, i) => [codes[i], row]));

  const owner = { userId, companyId };
  const parties = await bulkInsert(client, "tbl_party", PARTY_FIELDS,
    creates.map((row, i) => ({ ...row.party, party_type: partyType, party_code: codes[i], financial_year_id: financialYearId ?? null })), owner,
    "party_id, party_code, party_name");

  const addresses = [];
  const contacts = [];
  const created = parties.map((party) => {
    const { rowNumber, address, contact } = rowByCode.get(party.party_code);
    if (address) addresses.push({ party_id: party.party_id, ...address });
    if (contact) contacts.push({ party_id: party.party_id, ...contact });
    return { row: rowNumber, ...party };
  });
  await bulkInsert(client, "tbl_party_addresses", ADDRESS_FIELDS, addresses, owner, "address_id");
  await bulkInsert(client, "tbl_party_contact_person", CONTACT_FIELDS, contacts, owner, "person_id");
  return created.sort((a, b) => a.row - b.row);
}

function sendWorkbook(res, buffer, filename) {
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", buffer.length);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).end(buffer);
}

/** @param {"CUSTOMER"|"VENDOR"} partyType */
export function exportParties(partyType) {
  const name = partyType === "CUSTOMER" ? "customers" : "vendors";
  return async (req, res) => {
    const { companyId } = req.user;
    const status = String(req.query.status ?? "").trim().toLowerCase() || null;
    if (status && !["active", "inactive", "blacklisted"].includes(status)) {
      return res.status(400).json({ success: false, error: "status must be 'active', 'inactive' or 'blacklisted'" });
    }
    try {
      const companyPool = await getCompanyPool(companyId);
      // Lookup columns are named after the sheet column they fill but hold the name to show, not the id.
      const { rows: parties } = await companyPool.query(
        `SELECT p.party_code, p.party_name, p.phone, p.email, p.gst_no, p.pan_no, p.website, p.opening_balance, p.notes,
                COALESCE(cur.currency_code, cur.currency_name) AS currency_id,
                COALESCE((SELECT json_agg(json_build_object(
                    'address_type', a.address_type, 'address_label', a.address_label, 'attention_to', a.attention_to,
                    'address_phone', a.phone, 'address_line1', a.address_line1, 'address_line2', a.address_line2,
                    'country_id', co.country_name, 'state_id', st.state_name, 'city_id', ci.city_name, 'pincode', a.pincode
                  ) ORDER BY a.is_default DESC NULLS LAST, a.address_id)
                   FROM tbl_party_addresses a
                   LEFT JOIN country_mst co ON co.country_id = a.country_id
                   LEFT JOIN state_mst st ON st.state_id = a.state_id
                   LEFT JOIN city_mst ci ON ci.city_id = a.city_id
                  WHERE a.party_id = p.party_id AND a.company_id = p.company_id AND a.is_deleted = FALSE), '[]'::json) AS addresses,
                COALESCE((SELECT json_agg(json_build_object(
                    'contact_name', c.name, 'contact_phone', c.phone, 'contact_email', c.email) ORDER BY c.person_id)
                   FROM tbl_party_contact_person c
                  WHERE c.party_id = p.party_id AND c.company_id = p.company_id AND c.is_deleted = FALSE), '[]'::json) AS contacts
           FROM tbl_party p
           LEFT JOIN currency_mst cur ON cur.currency_id = p.currency_id
          WHERE p.company_id = $1 AND p.is_deleted = FALSE AND p.party_type = ANY($2::varchar[])
            AND ($3::text IS NULL OR p.status = $3)
          ORDER BY p.party_name, p.party_id`,
        [companyId, matchingPartyTypes(partyType), status]
      );
      return sendWorkbook(res, await buildPartyExport({ parties }), `${name}_${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (err) {
      console.error("[exportParties]", err);
      return res.status(500).json({ success: false, error: `Failed to export ${name}`, details: err.message });
    }
  };
}

/** @param {"CUSTOMER"|"VENDOR"} partyType */
export function downloadPartyImportTemplate(partyType) {
  return async (req, res) => {
    try {
      const companyPool = await getCompanyPool(req.user.companyId);
      const buffer = await buildPartyTemplate({ masters: await loadMasters(companyPool) });
      return sendWorkbook(res, buffer, `${partyType.toLowerCase()}_import_template.xlsx`);
    } catch (err) {
      console.error("[downloadPartyImportTemplate]", err);
      return res.status(500).json({ success: false, error: "Failed to build the import template", details: err.message });
    }
  };
}

/** @param {"CUSTOMER"|"VENDOR"} partyType */
export function importParties(partyType) {
  const moduleName = partyType === "CUSTOMER" ? "Customers" : "Vendors";
  return async (req, res) => {
    const { companyId, userId, roleId, financialYearId } = req.user;
    const { ipAddress, deviceInfo } = getRequestInfo(req);
    const dryRun = isTrue(req.query.dryRun ?? req.body?.dryRun);
    const skipInvalid = isTrue(req.query.skipInvalid ?? req.body?.skipInvalid);

    if (!req.file) {
      return res.status(400).json({ success: false, error: "Upload the Excel (.xlsx) or CSV (.csv) file in a form field named 'file'" });
    }

    let client;
    try {
      const parsed = await parsePartyFile(req.file.buffer, { fileName: req.file.originalname, partyType });
      const warnings = [
        ...parsed.unknownHeaders.map((h) => `Column '${h}' is not recognised and was ignored`),
        ...parsed.ignoredSheets.map((s) => `Sheet '${s}' was not read; only sheet '${parsed.sheetName}' is imported`),
      ];
      const companyPool = await getCompanyPool(companyId);
      client = await companyPool.connect();
      await client.query("BEGIN");
      // One import per company at a time, so uploading a file twice cannot create every party twice.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('tbl_party_import:' || $1::text))`, [companyId]);

      const masters = await loadMasters(client);
      const existing = await client.query(
        `SELECT party_id, party_code, party_name, gst_no FROM tbl_party
          WHERE company_id = $1 AND is_deleted = FALSE AND party_type = ANY($2::varchar[])`,
        [companyId, matchingPartyTypes(partyType)]
      );
      const { creates, errors } = validatePartyRows(parsed.rows, { ...masters, parties: existing.rows });

      const invalidRows = new Set(errors.map((e) => e.row)).size;
      const summary = { totalRows: parsed.rows.length, toCreate: creates.length, invalidRows };
      const report = { summary, errors: errors.slice(0, MAX_ERRORS_RETURNED), errorsTruncated: errors.length > MAX_ERRORS_RETURNED, warnings };

      if (dryRun) {
        await client.query("ROLLBACK");
        return res.status(200).json({
          success: invalidRows === 0, dryRun: true,
          message: invalidRows === 0 ? "The file is valid and ready to import" : `${invalidRows} row(s) have errors`, ...report,
        });
      }

      if (creates.length === 0 || (invalidRows > 0 && !skipInvalid)) {
        await client.query("ROLLBACK");
        return res.status(422).json({
          success: false,
          message: `Import failed: ${invalidRows} row(s) have errors. Nothing was imported - fix the rows listed and upload the file again.`, ...report,
        });
      }

      const created = await insertParties(client, companyPool, creates, { partyType, userId, companyId, financialYearId });
      await logAudit(client, {
        module_name: moduleName, page_name: `Import ${moduleName}`, table_name: "tbl_party", table_id: null,
        action_type: "CREATE", action_description: `${created.length} ${moduleName.toLowerCase()} created from import file '${req.file.originalname}'`,
        new_value: JSON.stringify(created), user_id: userId, role_id: roleId, ip_address: ipAddress, device_info: deviceInfo, company_id: companyId,
      });

      await client.query("COMMIT");
      return res.status(200).json({
        success: true,
        message: `Import complete: ${created.length} created${invalidRows ? `, ${invalidRows} row(s) skipped because of errors` : ""}`,
        ...report, summary: { ...summary, created: created.length, skipped: invalidRows }, created,
      });
    } catch (err) {
      await client?.query("ROLLBACK").catch(() => { });
      if (err.status === 400) return res.status(400).json({ success: false, error: err.message });
      console.error("[importParties]", err);
      if (err.code === "23505") {
        return res.status(409).json({ success: false, error: "A generated customer/vendor code already exists; check the number series. Nothing was imported.", details: err.detail });
      }
      if (err.code === "23503") {
        return res.status(409).json({ success: false, error: "A referenced master record changed during the import. Nothing was imported; try again.", details: err.detail });
      }
      return res.status(500).json({ success: false, error: "Failed to import. Nothing was imported.", details: err.message });
    } finally {
      client?.release();
    }
  };
}
