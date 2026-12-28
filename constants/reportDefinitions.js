// constants/reportDefinitions.js
//
// Every report served under /api/reports. A report is data, not code: adding an
// entry here is enough to get filtering, search, sorting, paging, totals, the
// catalogue entry and the dashboard section (see services/reportService.js).
//
//   module       group shown in the catalogue / dashboard
//   permissions  the caller needs ALL of them (existing "<module>:view" permissions)
//   columns      "key[:type[:sum]]" separated by spaces; type = text | date | number | money | id
//                ":sum" columns are added up in `totals`
//   totalsBy     columns the totals are split by. Money is never added across currencies.
//   where        base conditions; $1 is always the company id
//   date         column that ?from= / ?to= apply to
//   filters      query param -> [sql column, "id" | "int" | "text"]
//   scope        employee id column; limits rows to the caller's reporting line
//                unless they hold hr_scope:all (same rule as the HRMS lists)
//   range        the SQL itself needs the period: sql receives {from, to} placeholders
//   dashboard    include its totals in GET /api/reports/dashboard
//   sql          ({ where, from, to }) => SELECT exposing at least the listed columns

const personName = (alias) => `NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), '')`;

/** Currency code of a document; documents saved without a currency count as base currency. */
const CURRENCY = `COALESCE(cur.currency_code, (SELECT bc.currency_code FROM currency_mst bc
    WHERE bc.is_base_currency = TRUE AND bc.is_deleted = FALSE LIMIT 1))`;

const words = (s) => s.trim().split(/\s+/);

// ---------------------------------------------------------------------------
// Invoice / purchase invoice balances
// ---------------------------------------------------------------------------
// Marking an invoice "paid" only changes its status, paid_amount / balance_due
// keep their old values. So "paid" means fully settled here, and issued credit /
// debit notes reduce what is still owed. Drafts and cancelled documents owe nothing.

const BILLS = {
    sales: {
        table: "tbl_invoice", id: "invoice_id", dead: "('draft', 'cancelled')",
        notes: "credit_notes", itemTable: "tbl_invoice_items",
    },
    purchase: {
        table: "tbl_purchase_invoices", id: "purchase_invoice_id", dead: "('draft')",
        notes: "debit_notes", itemTable: "tbl_purchase_invoice_items",
    },
};

/** FROM-able subquery `d`: the bill plus settled_amount, note_amount and outstanding_amount. */
const billSource = ({ table, id, dead, notes }) => `(
    SELECT b.*, n.note_amount,
           CASE WHEN b.status = 'paid' THEN GREATEST(COALESCE(b.total_amount, 0) - n.note_amount, 0) ELSE COALESCE(b.paid_amount, 0) END AS settled_amount,
           CASE WHEN b.status = 'paid' OR b.status IN ${dead} THEN 0
                ELSE COALESCE(b.total_amount, 0) - COALESCE(b.paid_amount, 0) - n.note_amount END AS outstanding_amount
      FROM ${table} b
      CROSS JOIN LATERAL (
          SELECT COALESCE(SUM(cn.total_amount), 0) AS note_amount FROM ${notes} cn
           WHERE cn.${id} = b.${id} AND cn.company_id = b.company_id
             AND cn.status IN ('issued', 'applied') AND cn.is_deleted = FALSE) n
     WHERE b.company_id = $1) d`;

// ---------------------------------------------------------------------------
// Report factories for shapes that repeat
// ---------------------------------------------------------------------------

/** One row per document header (quotation, sales order, invoice ...). */
function documentRegister({ module, title, permission, table, source, id, no, date, extra = [], project = false, bill = false }) {
    const billColumns = bill ? " settled_amount:money:sum note_amount:money:sum outstanding_amount:money:sum" : "";
    return {
        module, title, permissions: [permission], dashboard: true,
        description: "One row per document. Totals are split by currency and status.",
        columns: `${id}:id ${no} ${date}:date ${extra.map((c) => `${c}:date`).join(" ")} party_id:id party_name ${project ? "project_id:id project_name" : ""}
            currency_code subtotal_amount:money:sum discount_value:money:sum total_tax_amount:money:sum total_amount:money:sum${billColumns} status`,
        totalsBy: ["currency_code", "status"],
        where: "d.company_id = $1 AND d.is_deleted = FALSE",
        date: `d.${date}`,
        filters: { party_id: ["d.party_id", "id"], status: ["d.status", "text"], ...(project && { project_id: ["d.project_id", "id"] }) },
        search: [no, "party_name"],
        order: `${date} DESC NULLS LAST, ${id} DESC`,
        sql: ({ where }) => `
            SELECT d.*, p.party_name, ${CURRENCY} AS currency_code${project ? ", pr.project_name" : ""}
              FROM ${source ?? `${table} d`}
              LEFT JOIN tbl_party p ON p.party_id = d.party_id
              LEFT JOIN currency_mst cur ON cur.currency_id = d.currency_id
              ${project ? "LEFT JOIN tbl_project pr ON pr.project_id = d.project_id" : ""}
             WHERE ${where}`,
    };
}

/** Credit / debit notes; the currency comes from the invoice they correct. */
function noteRegister({ module, title, permission, table, id, no, date, bill, billNo }) {
    return {
        module, title, permissions: [permission], dashboard: true,
        description: "One row per note with the invoice it corrects.",
        columns: `${id}:id ${no} ${date}:date ${bill.id}:id ${billNo} party_id:id party_name reason_name currency_code
            subtotal_amount:money:sum discount_value:money:sum total_tax_amount:money:sum total_amount:money:sum status`,
        totalsBy: ["currency_code", "status"],
        where: "d.company_id = $1 AND d.is_deleted = FALSE",
        date: `d.${date}`,
        filters: { party_id: ["d.party_id", "id"], status: ["d.status", "text"], project_id: ["b.project_id", "id"] },
        search: [no, billNo, "party_name"],
        order: `${date} DESC NULLS LAST, ${id} DESC`,
        sql: ({ where }) => `
            SELECT d.*, b.${billNo}, p.party_name, r.reason_name, ${CURRENCY} AS currency_code
              FROM ${table} d
              LEFT JOIN ${bill.table} b ON b.${bill.id} = d.${bill.id}
              LEFT JOIN tbl_party p ON p.party_id = d.party_id
              LEFT JOIN cr_dr_reason_mst r ON r.reason_id = d.reason_id
              LEFT JOIN currency_mst cur ON cur.currency_id = b.currency_id
             WHERE ${where}`,
    };
}

const liveBill = (bill) => `d.company_id = $1 AND d.is_deleted = FALSE AND d.status NOT IN ${bill.dead}`;

function byParty({ module, title, permission, bill, date }) {
    return {
        module, title, permissions: [permission],
        description: "Finalised invoices per party and currency (drafts and cancelled excluded).",
        columns: `party_id:id party_code party_name currency_code invoice_count:number:sum invoiced_amount:money:sum note_amount:money:sum
            net_amount:money:sum settled_amount:money:sum outstanding_amount:money:sum last_invoice_date:date`,
        totalsBy: ["currency_code"],
        where: liveBill(bill), date: `d.${date}`,
        filters: { party_id: ["d.party_id", "id"], project_id: ["d.project_id", "id"] },
        search: ["party_code", "party_name"],
        order: "net_amount DESC, party_id",
        sql: ({ where }) => `
            SELECT d.party_id, p.party_code, p.party_name, ${CURRENCY} AS currency_code, COUNT(*) AS invoice_count,
                   COALESCE(SUM(d.total_amount), 0) AS invoiced_amount, SUM(d.note_amount) AS note_amount,
                   COALESCE(SUM(d.total_amount), 0) - SUM(d.note_amount) AS net_amount,
                   SUM(d.settled_amount) AS settled_amount, SUM(d.outstanding_amount) AS outstanding_amount,
                   MAX(d.${date}) AS last_invoice_date
              FROM ${billSource(bill)}
              LEFT JOIN tbl_party p ON p.party_id = d.party_id
              LEFT JOIN currency_mst cur ON cur.currency_id = d.currency_id
             WHERE ${where}
             GROUP BY d.party_id, p.party_code, p.party_name, cur.currency_code`,
    };
}

function byItem({ module, title, permission, bill, date }) {
    return {
        module, title, permissions: [permission],
        description: "Invoiced lines per item, unit and currency (drafts and cancelled excluded, before credit/debit notes).",
        columns: `item_id:id item_code item_name unit_name currency_code invoice_count:number quantity:number
            taxable_amount:money:sum tax_amount:money:sum total_amount:money:sum average_rate:money`,
        totalsBy: ["currency_code"],
        where: `${liveBill(bill)} AND l.is_deleted = FALSE`, date: `d.${date}`,
        filters: { item_id: ["l.item_id", "id"], category_id: ["it.item_category", "id"], party_id: ["d.party_id", "id"], project_id: ["d.project_id", "id"] },
        search: ["item_code", "item_name"],
        order: "total_amount DESC, item_name",
        sql: ({ where }) => `
            SELECT l.item_id, it.item_code, COALESCE(it.item_name, l.description) AS item_name, un.unit_name, ${CURRENCY} AS currency_code,
                   COUNT(DISTINCT d.${bill.id}) AS invoice_count, SUM(l.quantity) AS quantity,
                   SUM(COALESCE(l.total_rate, 0) - COALESCE(l.discount_flat, 0)) AS taxable_amount,
                   COALESCE(SUM(l.tax_amount), 0) AS tax_amount, COALESCE(SUM(l.total_amount), 0) AS total_amount,
                   ROUND(SUM(COALESCE(l.total_rate, 0) - COALESCE(l.discount_flat, 0)) / NULLIF(SUM(l.quantity), 0), 2) AS average_rate
              FROM ${bill.table} d
              JOIN ${bill.itemTable} l ON l.${bill.id} = d.${bill.id}
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN currency_mst cur ON cur.currency_id = d.currency_id
             WHERE ${where}
             GROUP BY l.item_id, it.item_code, COALESCE(it.item_name, l.description), un.unit_name, cur.currency_code`,
    };
}

function ageing({ module, title, permission, bill, no, date }) {
    const bucket = (cond) => `CASE WHEN ${cond} THEN d.outstanding_amount ELSE 0 END`;
    const age = `(CURRENT_DATE - COALESCE(d.due_date, d.${date}))`;
    return {
        module, title, permissions: [permission], dashboard: true,
        description: "Unpaid invoices as of today, aged by due date (invoice date when no due date is set).",
        columns: `${bill.id}:id ${no} ${date}:date due_date:date party_id:id party_name currency_code total_amount:money:sum settled_amount:money:sum
            note_amount:money:sum outstanding_amount:money:sum days_overdue:number not_due:money:sum days_1_30:money:sum
            days_31_60:money:sum days_61_90:money:sum days_over_90:money:sum status`,
        totalsBy: ["currency_code"],
        where: `${liveBill(bill)} AND d.outstanding_amount > 0`, date: `d.${date}`,
        filters: { party_id: ["d.party_id", "id"], project_id: ["d.project_id", "id"], status: ["d.status", "text"] },
        search: [no, "party_name"],
        order: `days_overdue DESC NULLS LAST, ${bill.id}`,
        sql: ({ where }) => `
            SELECT d.*, p.party_name, ${CURRENCY} AS currency_code, GREATEST(${age}, 0) AS days_overdue,
                   ${bucket(`COALESCE(${age}, 0) <= 0`)} AS not_due, ${bucket(`${age} BETWEEN 1 AND 30`)} AS days_1_30,
                   ${bucket(`${age} BETWEEN 31 AND 60`)} AS days_31_60, ${bucket(`${age} BETWEEN 61 AND 90`)} AS days_61_90,
                   ${bucket(`${age} > 90`)} AS days_over_90
              FROM ${billSource(bill)}
              LEFT JOIN tbl_party p ON p.party_id = d.party_id
              LEFT JOIN currency_mst cur ON cur.currency_id = d.currency_id
             WHERE ${where}`,
    };
}

/** Rows that hang off a project (tasks, milestones, BOQ, costs, DPR). `t` = the child table. */
function projectChild({ title, permissions, description, table, columns, select = "", joins = "", date, filters = {}, search = [], order, totalsBy = [], dashboard = false }) {
    return {
        module: "projects", title, permissions, description, totalsBy, dashboard, date, order,
        columns: `project_id:id project_code project_name ${columns}`,
        where: "t.company_id = $1 AND t.is_deleted = FALSE AND pr.is_deleted = FALSE",
        filters: { project_id: ["t.project_id", "id"], ...filters },
        search: ["project_code", "project_name", ...search],
        sql: ({ where }) => `
            SELECT t.*, pr.project_code, pr.project_name${select}
              FROM ${table} t JOIN tbl_project pr ON pr.project_id = t.project_id ${joins}
             WHERE ${where}`,
    };
}

/** Rows that belong to one employee. `t` = the HR table, always joined to hr_employees e. */
function employeeRows({ title, permission, description, table, columns, select = "", joins = "", where = "", date, filters = {}, order, totalsBy = [], dashboard = false, scoped = true }) {
    return {
        module: "hr", title, permissions: [permission], description, totalsBy, dashboard, date, order,
        ...(scoped && { scope: "t.employee_id" }),
        columns: `employee_id:id employee_code employee_name department_name ${columns}`,
        where: `t.company_id = $1${where}`,
        filters: { employee_id: ["t.employee_id", "id"], department_id: ["e.department_id", "id"], ...filters },
        search: ["employee_code", "employee_name"],
        sql: ({ where: conditions }) => `
            SELECT t.*, e.employee_code, ${personName("e")} AS employee_name, dep.department_name${select}
              FROM ${table} t JOIN hr_employees e ON e.employee_id = t.employee_id
              LEFT JOIN departments dep ON dep.department_id = e.department_id ${joins}
             WHERE ${conditions}`,
    };
}

export const REPORTS = {
    // ---- CRM ---------------------------------------------------------------
    "lead-register": {
        module: "crm", title: "Lead Register", permissions: ["lead:view"], dashboard: true,
        description: "Every lead with source, owner and follow-up date.",
        columns: `lead_id:id lead_no created_at:date company_name contact_name phone email source_name industry_name city_name assigned_to_name
            rating estimated_value:money:sum next_follow_up_date:date status lost_reason`,
        totalsBy: ["status"],
        where: "l.company_id = $1 AND l.is_deleted = FALSE", date: "l.created_at::date",
        filters: {
            status: ["l.status", "text"], rating: ["l.rating", "text"], assigned_to: ["l.assigned_to", "id"],
            lead_source_id: ["l.lead_source_id", "id"], party_id: ["l.party_id", "id"],
        },
        search: ["lead_no", "company_name", "contact_name", "phone", "email"], order: "created_at DESC, lead_id DESC",
        sql: ({ where }) => `
            SELECT l.*, s.source_name, i.industry_name, ct.city_name, ${personName("u")} AS assigned_to_name
              FROM tbl_lead l
              LEFT JOIN lead_sources s ON s.lead_source_id = l.lead_source_id
              LEFT JOIN industries i ON i.industry_id = l.industry_id
              LEFT JOIN city_mst ct ON ct.city_id = l.city_id
              LEFT JOIN users u ON u.user_id = l.assigned_to
             WHERE ${where}`,
    },
    "lead-source-performance": {
        module: "crm", title: "Lead Source Performance", permissions: ["lead:view"],
        description: "Leads, conversions and losses per source.",
        columns: "lead_source_id:id source_name total_leads:number:sum open_leads:number:sum converted_leads:number:sum lost_leads:number:sum conversion_percent:number estimated_value:money:sum",
        where: "l.company_id = $1 AND l.is_deleted = FALSE", date: "l.created_at::date",
        filters: { assigned_to: ["l.assigned_to", "id"] }, search: ["source_name"], order: "total_leads DESC, source_name",
        sql: ({ where }) => `
            SELECT l.lead_source_id, COALESCE(s.source_name, 'Not specified') AS source_name, COUNT(*) AS total_leads,
                   COUNT(*) FILTER (WHERE l.status NOT IN ('converted', 'lost')) AS open_leads,
                   COUNT(*) FILTER (WHERE l.status = 'converted') AS converted_leads,
                   COUNT(*) FILTER (WHERE l.status = 'lost') AS lost_leads,
                   ROUND(100.0 * COUNT(*) FILTER (WHERE l.status = 'converted') / COUNT(*), 2) AS conversion_percent,
                   COALESCE(SUM(l.estimated_value), 0) AS estimated_value
              FROM tbl_lead l LEFT JOIN lead_sources s ON s.lead_source_id = l.lead_source_id
             WHERE ${where} GROUP BY l.lead_source_id, s.source_name`,
    },
    "enquiry-register": {
        module: "crm", title: "Enquiry Register", permissions: ["enquiry:view"], dashboard: true,
        description: "Every enquiry / tender with customer, value and stage.",
        columns: `enquiry_id:id enquiry_no enquiry_date:date enquiry_title customer_name project_type project_location is_tender submission_due_date:date
            assigned_to_name priority currency_code estimated_value:money:sum next_follow_up_date:date status lost_reason`,
        totalsBy: ["currency_code", "status"],
        where: "e.company_id = $1 AND e.is_deleted = FALSE", date: "e.enquiry_date",
        filters: {
            status: ["e.status", "text"], priority: ["e.priority", "text"], project_type: ["e.project_type", "text"],
            assigned_to: ["e.assigned_to", "id"], party_id: ["e.party_id", "id"], lead_id: ["e.lead_id", "id"],
        },
        search: ["enquiry_no", "enquiry_title", "customer_name"], order: "enquiry_date DESC, enquiry_id DESC",
        sql: ({ where }) => `
            SELECT e.*, COALESCE(p.party_name, l.company_name) AS customer_name, ${CURRENCY} AS currency_code, ${personName("u")} AS assigned_to_name
              FROM tbl_enquiry e
              LEFT JOIN tbl_party p ON p.party_id = e.party_id
              LEFT JOIN tbl_lead l ON l.lead_id = e.lead_id
              LEFT JOIN users u ON u.user_id = e.assigned_to
              LEFT JOIN currency_mst cur ON cur.currency_id = e.currency_id
             WHERE ${where}`,
    },
    "crm-activities": {
        module: "crm", title: "CRM Activities", permissions: ["lead:view", "enquiry:view"],
        description: "Calls, meetings, visits and notes logged on leads and enquiries.",
        columns: "activity_id:id activity_date:date activity_type lead_id:id lead_no enquiry_id:id enquiry_no customer_name subject outcome done_by_name next_follow_up_date:date",
        totalsBy: ["activity_type"],
        where: "a.company_id = $1 AND a.is_deleted = FALSE", date: "a.activity_date::date",
        filters: { activity_type: ["a.activity_type", "text"], done_by: ["a.done_by", "id"], lead_id: ["a.lead_id", "id"], enquiry_id: ["a.enquiry_id", "id"] },
        search: ["lead_no", "enquiry_no", "customer_name", "subject"], order: "activity_date DESC, activity_id DESC",
        sql: ({ where }) => `
            SELECT a.*, l.lead_no, e.enquiry_no, COALESCE(p.party_name, l.company_name, el.company_name) AS customer_name, ${personName("u")} AS done_by_name
              FROM tbl_crm_activity a
              LEFT JOIN tbl_lead l ON l.lead_id = a.lead_id
              LEFT JOIN tbl_enquiry e ON e.enquiry_id = a.enquiry_id
              LEFT JOIN tbl_lead el ON el.lead_id = e.lead_id
              LEFT JOIN tbl_party p ON p.party_id = e.party_id
              LEFT JOIN users u ON u.user_id = a.done_by
             WHERE ${where}`,
    },

    // ---- Parties and items -------------------------------------------------
    "party-list": {
        module: "masters", title: "Customer / Vendor List", permissions: ["customer:view", "vendor:view"], dashboard: true,
        description: "Customers and vendors with contact and tax details.",
        columns: "party_id:id party_code party_name party_type phone email gst_no pan_no currency_code opening_balance:money status",
        totalsBy: ["party_type", "status"],
        where: "p.company_id = $1 AND p.is_deleted = FALSE",
        filters: { party_type: ["p.party_type", "text"], status: ["p.status", "text"], party_id: ["p.party_id", "id"] },
        search: ["party_code", "party_name", "phone", "email", "gst_no"], order: "party_name, party_id",
        sql: ({ where }) => `
            SELECT p.*, ${CURRENCY} AS currency_code FROM tbl_party p
              LEFT JOIN currency_mst cur ON cur.currency_id = p.currency_id WHERE ${where}`,
    },
    "item-list": {
        module: "masters", title: "Item List", permissions: ["items:view"], dashboard: true,
        description: "Items with type, category, unit, tax and rates.",
        columns: "item_id:id item_code item_name item_type_name category_name hsn_code unit_name tax_percentage:number sales_rate:money purchase_rate:money status",
        totalsBy: ["status"],
        where: "it.company_id = $1 AND it.is_deleted = FALSE",
        filters: { status: ["it.status", "text"], item_type_id: ["it.item_type", "id"], category_id: ["it.item_category", "id"] },
        search: ["item_code", "item_name", "hsn_code"], order: "item_name, item_id",
        sql: ({ where }) => `
            SELECT it.*, ty.item_type_name, ca.category_name, un.unit_name, tx.tax_percentage
              FROM tbl_items it
              LEFT JOIN item_type ty ON ty.item_type_id = it.item_type
              LEFT JOIN item_categories ca ON ca.category_id = it.item_category
              LEFT JOIN units_of_measure un ON un.unit_id = it.unit_id
              LEFT JOIN tax_types tx ON tx.tax_id = it.tax_id
             WHERE ${where}`,
    },

    // ---- Sales -------------------------------------------------------------
    "quotation-register": documentRegister({ module: "sales", title: "Quotation Register", permission: "quotation:view", table: "tbl_quotation", id: "quotation_id", no: "quotation_no", date: "quotation_date", extra: ["valid_until"] }),
    "sales-order-register": documentRegister({ module: "sales", title: "Sales Order Register", permission: "sales_order:view", table: "tbl_sales_order", id: "sales_order_id", no: "sales_order_no", date: "sales_order_date", extra: ["expected_delivery_date"], project: true }),
    "proforma-register": documentRegister({ module: "sales", title: "Proforma Register", permission: "proforma:view", table: "tbl_proforma", id: "proforma_id", no: "proforma_no", date: "proforma_date", extra: ["valid_until"], project: true }),
    "delivery-challan-register": documentRegister({ module: "sales", title: "Delivery Challan Register", permission: "delivery_challan:view", table: "tbl_delivery_challan", id: "delivery_challan_id", no: "delivery_challan_no", date: "delivery_date", extra: ["expected_delivery_date"], project: true }),
    "sales-register": documentRegister({ module: "sales", title: "Sales Invoice Register", permission: "invoice:view", source: billSource(BILLS.sales), id: "invoice_id", no: "invoice_no", date: "invoice_date", extra: ["due_date"], project: true, bill: true }),
    "credit-note-register": noteRegister({ module: "sales", title: "Credit Note Register", permission: "credit_notes:view", table: "credit_notes", id: "credit_note_id", no: "credit_note_no", date: "credit_date", bill: BILLS.sales, billNo: "invoice_no" }),
    "sales-by-customer": byParty({ module: "sales", title: "Sales by Customer", permission: "invoice:view", bill: BILLS.sales, date: "invoice_date" }),
    "sales-by-item": byItem({ module: "sales", title: "Sales by Item", permission: "invoice:view", bill: BILLS.sales, date: "invoice_date" }),
    "receivables-ageing": ageing({ module: "sales", title: "Customer Outstanding (Ageing)", permission: "invoice:view", bill: BILLS.sales, no: "invoice_no", date: "invoice_date" }),

    // ---- Purchase ----------------------------------------------------------
    "purchase-order-register": documentRegister({ module: "purchase", title: "Purchase Order Register", permission: "purchase_order:view", table: "tbl_purchase_orders", id: "purchase_order_id", no: "purchase_order_no", date: "purchase_order_date", extra: ["due_date"], project: true }),
    "purchase-register": documentRegister({ module: "purchase", title: "Purchase Invoice Register", permission: "purchase_invoice:view", source: billSource(BILLS.purchase), id: "purchase_invoice_id", no: "pi_no", date: "pi_date", extra: ["due_date"], project: true, bill: true }),
    "debit-note-register": noteRegister({ module: "purchase", title: "Debit Note Register", permission: "debit_notes:view", table: "debit_notes", id: "debit_note_id", no: "debit_note_no", date: "debit_date", bill: BILLS.purchase, billNo: "pi_no" }),
    "purchase-by-vendor": byParty({ module: "purchase", title: "Purchase by Vendor", permission: "purchase_invoice:view", bill: BILLS.purchase, date: "pi_date" }),
    "purchase-by-item": byItem({ module: "purchase", title: "Purchase by Item", permission: "purchase_invoice:view", bill: BILLS.purchase, date: "pi_date" }),
    "payables-ageing": ageing({ module: "purchase", title: "Vendor Outstanding (Ageing)", permission: "purchase_invoice:view", bill: BILLS.purchase, no: "pi_no", date: "pi_date" }),

    // ---- Tax ---------------------------------------------------------------
    "tax-summary": {
        module: "accounts", title: "Monthly Sales, Purchase and Tax Summary",
        permissions: ["invoice:view", "purchase_invoice:view", "credit_notes:view", "debit_notes:view"], dashboard: true,
        description: "Per month and currency, net of issued credit and debit notes. net_tax = output tax - input tax.",
        columns: "month currency_code sales_amount:money:sum output_tax:money:sum purchase_amount:money:sum input_tax:money:sum net_tax:money:sum",
        totalsBy: ["currency_code"],
        where: "t.company_id = $1", date: "t.doc_date", filters: { project_id: ["t.project_id", "id"], party_id: ["t.party_id", "id"] },
        order: "month DESC NULLS LAST, currency_code",
        sql: ({ where }) => `
            SELECT to_char(t.doc_date, 'YYYY-MM') AS month, ${CURRENCY} AS currency_code,
                   SUM(t.sales) AS sales_amount, SUM(t.output_tax) AS output_tax, SUM(t.purchase) AS purchase_amount, SUM(t.input_tax) AS input_tax,
                   SUM(t.output_tax) - SUM(t.input_tax) AS net_tax
              FROM (
                SELECT company_id, party_id, project_id, currency_id, invoice_date AS doc_date, COALESCE(total_amount, 0) AS sales,
                       COALESCE(total_tax_amount, 0) AS output_tax, 0 AS purchase, 0 AS input_tax
                  FROM tbl_invoice WHERE is_deleted = FALSE AND status NOT IN ('draft', 'cancelled')
                UNION ALL
                SELECT n.company_id, n.party_id, b.project_id, b.currency_id, n.credit_date, -COALESCE(n.total_amount, 0), -COALESCE(n.total_tax_amount, 0), 0, 0
                  FROM credit_notes n JOIN tbl_invoice b ON b.invoice_id = n.invoice_id
                 WHERE n.is_deleted = FALSE AND n.status IN ('issued', 'applied')
                UNION ALL
                SELECT company_id, party_id, project_id, currency_id, pi_date, 0, 0, COALESCE(total_amount, 0), COALESCE(total_tax_amount, 0)
                  FROM tbl_purchase_invoices WHERE is_deleted = FALSE AND status <> 'draft'
                UNION ALL
                SELECT n.company_id, n.party_id, b.project_id, b.currency_id, n.debit_date, 0, 0, -COALESCE(n.total_amount, 0), -COALESCE(n.total_tax_amount, 0)
                  FROM debit_notes n JOIN tbl_purchase_invoices b ON b.purchase_invoice_id = n.purchase_invoice_id
                 WHERE n.is_deleted = FALSE AND n.status IN ('issued', 'applied')
              ) t LEFT JOIN currency_mst cur ON cur.currency_id = t.currency_id
             WHERE ${where} GROUP BY 1, cur.currency_code`,
    },
    "sales-hsn-summary": {
        module: "accounts", title: "HSN-wise Sales Summary", permissions: ["invoice:view"],
        description: "Taxable value and line tax per HSN code and tax rate (drafts and cancelled excluded, before credit notes).",
        columns: "hsn_code tax_percent:number currency_code quantity:number taxable_amount:money:sum tax_amount:money:sum total_amount:money:sum",
        totalsBy: ["currency_code"],
        where: `${liveBill(BILLS.sales)} AND l.is_deleted = FALSE`, date: "d.invoice_date",
        filters: { party_id: ["d.party_id", "id"], project_id: ["d.project_id", "id"] }, search: ["hsn_code"], order: "hsn_code, tax_percent",
        sql: ({ where }) => `
            SELECT COALESCE(NULLIF(l.hsn_code, ''), 'Not specified') AS hsn_code, l.tax_percent, ${CURRENCY} AS currency_code, SUM(l.quantity) AS quantity,
                   SUM(COALESCE(l.total_rate, 0) - COALESCE(l.discount_flat, 0)) AS taxable_amount,
                   COALESCE(SUM(l.tax_amount), 0) AS tax_amount, COALESCE(SUM(l.total_amount), 0) AS total_amount
              FROM tbl_invoice d JOIN tbl_invoice_items l ON l.invoice_id = d.invoice_id
              LEFT JOIN currency_mst cur ON cur.currency_id = d.currency_id
             WHERE ${where} GROUP BY 1, l.tax_percent, cur.currency_code`,
    },

    // ---- Inventory ---------------------------------------------------------
    "stock-summary": {
        module: "inventory", title: "Current Stock", permissions: ["stock:view"], dashboard: true,
        description: "On-hand quantity per item, warehouse and batch. Value uses the item's average GRN rate and is empty when it was never received through a GRN.",
        columns: "item_id:id item_code item_name unit_name warehouse_id:id warehouse_name batch_id:id batch_no current_stock:number average_grn_rate:money stock_value:money:sum",
        totalsBy: ["warehouse_name"],
        where: "sl.company_id = $1 AND sl.is_deleted = FALSE",
        filters: { item_id: ["sl.item_id", "id"], warehouse_id: ["sl.warehouse_id", "id"], batch_id: ["sl.batch_id", "id"], category_id: ["it.item_category", "id"] },
        search: ["item_code", "item_name", "batch_no"], order: "item_name, warehouse_name, batch_no",
        sql: ({ where }) => `
            SELECT s.*, ROUND(r.rate, 2) AS average_grn_rate, ROUND(s.current_stock * r.rate, 2) AS stock_value
              FROM (
                SELECT sl.item_id, it.item_code, it.item_name, un.unit_name, sl.warehouse_id, wh.warehouse_name, sl.batch_id, ib.batch_no,
                       SUM(CASE WHEN sl.txn_type = 'IN' THEN sl.quantity ELSE -sl.quantity END) AS current_stock
                  FROM stock_ledger sl
                  JOIN tbl_items it ON it.item_id = sl.item_id
                  JOIN warehouse_mst wh ON wh.warehouse_id = sl.warehouse_id
                  LEFT JOIN units_of_measure un ON un.unit_id = it.unit_id
                  LEFT JOIN item_batches ib ON ib.batch_id = sl.batch_id
                 WHERE ${where}
                 GROUP BY sl.item_id, it.item_code, it.item_name, un.unit_name, sl.warehouse_id, wh.warehouse_name, sl.batch_id, ib.batch_no
              ) s
              LEFT JOIN (
                SELECT item_id, SUM(quantity * rate) / SUM(quantity) AS rate FROM stock_ledger
                 WHERE company_id = $1 AND is_deleted = FALSE AND txn_type = 'IN' AND txn_source = 'GRN' AND rate IS NOT NULL GROUP BY item_id
              ) r ON r.item_id = s.item_id`,
    },
    "stock-movement": {
        module: "inventory", title: "Stock Movement (Opening / In / Out / Closing)", permissions: ["stock:view"], range: true,
        description: "Per item and warehouse for the period. Without dates it covers the whole history.",
        columns: "item_id:id item_code item_name unit_name warehouse_id:id warehouse_name opening_stock:number stock_in:number stock_out:number closing_stock:number",
        where: "sl.company_id = $1 AND sl.is_deleted = FALSE",
        filters: { item_id: ["sl.item_id", "id"], warehouse_id: ["sl.warehouse_id", "id"], category_id: ["it.item_category", "id"] },
        search: ["item_code", "item_name"], order: "item_name, warehouse_name",
        sql: ({ where, from, to }) => {
            const signed = "CASE WHEN sl.txn_type = 'IN' THEN sl.quantity ELSE -sl.quantity END";
            const inPeriod = `(${from}::date IS NULL OR sl.txn_date >= ${from}::date)`;
            return `
            SELECT sl.item_id, it.item_code, it.item_name, un.unit_name, sl.warehouse_id, wh.warehouse_name,
                   COALESCE(SUM(${signed}) FILTER (WHERE NOT ${inPeriod}), 0) AS opening_stock,
                   COALESCE(SUM(sl.quantity) FILTER (WHERE sl.txn_type = 'IN' AND ${inPeriod}), 0) AS stock_in,
                   COALESCE(SUM(sl.quantity) FILTER (WHERE sl.txn_type = 'OUT' AND ${inPeriod}), 0) AS stock_out,
                   SUM(${signed}) AS closing_stock
              FROM stock_ledger sl
              JOIN tbl_items it ON it.item_id = sl.item_id
              JOIN warehouse_mst wh ON wh.warehouse_id = sl.warehouse_id
              LEFT JOIN units_of_measure un ON un.unit_id = it.unit_id
             WHERE ${where} AND (${to}::date IS NULL OR sl.txn_date <= ${to}::date)
             GROUP BY sl.item_id, it.item_code, it.item_name, un.unit_name, sl.warehouse_id, wh.warehouse_name`;
        },
    },
    "stock-ledger": {
        module: "inventory", title: "Stock Ledger", permissions: ["stock:view"],
        description: "Every stock movement, latest first.",
        columns: "stock_ledger_id:id txn_date:date item_id:id item_code item_name warehouse_name batch_no txn_type txn_source source_id:id quantity:number unit_name rate:money remarks",
        totalsBy: ["txn_type", "txn_source"],
        where: "sl.company_id = $1 AND sl.is_deleted = FALSE", date: "sl.txn_date",
        filters: { item_id: ["sl.item_id", "id"], warehouse_id: ["sl.warehouse_id", "id"], batch_id: ["sl.batch_id", "id"], txn_type: ["sl.txn_type", "text"], txn_source: ["sl.txn_source", "text"] },
        search: ["item_code", "item_name", "batch_no"], order: "txn_date DESC, stock_ledger_id DESC",
        sql: ({ where }) => `
            SELECT sl.*, it.item_code, it.item_name, wh.warehouse_name, ib.batch_no, un.unit_name
              FROM stock_ledger sl
              JOIN tbl_items it ON it.item_id = sl.item_id
              JOIN warehouse_mst wh ON wh.warehouse_id = sl.warehouse_id
              LEFT JOIN item_batches ib ON ib.batch_id = sl.batch_id
              LEFT JOIN units_of_measure un ON un.unit_id = sl.unit_id
             WHERE ${where}`,
    },
    "batch-expiry": {
        module: "inventory", title: "Batch Expiry", permissions: ["stock:view", "item_batches:view"],
        description: "Batches still in stock that carry an expiry date, soonest first. from / to filter the expiry date.",
        columns: "batch_id:id batch_no item_id:id item_code item_name mfg_date:date expiry_date:date days_to_expiry:number current_stock:number",
        where: "ib.company_id = $1 AND ib.is_deleted = FALSE AND ib.expiry_date IS NOT NULL", date: "ib.expiry_date",
        filters: { item_id: ["ib.item_id", "id"], warehouse_id: ["sl.warehouse_id", "id"] },
        search: ["batch_no", "item_code", "item_name"], order: "expiry_date, batch_id",
        sql: ({ where }) => `
            SELECT ib.batch_id, ib.batch_no, ib.item_id, it.item_code, it.item_name, ib.mfg_date, ib.expiry_date, ib.expiry_date - CURRENT_DATE AS days_to_expiry,
                   SUM(CASE WHEN sl.txn_type = 'IN' THEN sl.quantity ELSE -sl.quantity END) AS current_stock
              FROM item_batches ib
              JOIN tbl_items it ON it.item_id = ib.item_id
              JOIN stock_ledger sl ON sl.batch_id = ib.batch_id AND sl.company_id = $1 AND sl.is_deleted = FALSE
             WHERE ${where}
             GROUP BY ib.batch_id, it.item_code, it.item_name
            HAVING SUM(CASE WHEN sl.txn_type = 'IN' THEN sl.quantity ELSE -sl.quantity END) > 0`,
    },
    "stock-transfer-register": {
        module: "inventory", title: "Stock Transfer Register", permissions: ["stock_transfer:view"],
        description: "One row per transferred item.",
        columns: "stock_transfer_id:id transfer_no transfer_date:date from_warehouse to_warehouse item_id:id item_code item_name quantity:number unit_name status",
        totalsBy: ["status"],
        where: "h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE", date: "h.transfer_date",
        filters: { status: ["h.status", "text"], item_id: ["l.item_id", "id"], from_warehouse_id: ["h.from_warehouse_id", "id"], to_warehouse_id: ["h.to_warehouse_id", "id"] },
        search: ["transfer_no", "item_code", "item_name"], order: "transfer_date DESC, stock_transfer_id DESC, item_id",
        sql: ({ where }) => `
            SELECT h.*, l.item_id, l.quantity, it.item_code, it.item_name, un.unit_name, fw.warehouse_name AS from_warehouse, tw.warehouse_name AS to_warehouse
              FROM stock_transfer h JOIN stock_transfer_items l ON l.stock_transfer_id = h.stock_transfer_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN warehouse_mst fw ON fw.warehouse_id = h.from_warehouse_id
              LEFT JOIN warehouse_mst tw ON tw.warehouse_id = h.to_warehouse_id
             WHERE ${where}`,
    },
    "stock-adjustment-register": {
        module: "inventory", title: "Stock Adjustment Register", permissions: ["stock_adjustment:view"],
        description: "One row per adjusted item.",
        columns: "stock_adjustment_id:id adjustment_no adjustment_date:date warehouse_name item_id:id item_code item_name adjustment_type quantity:number unit_name reason status",
        totalsBy: ["status", "adjustment_type"],
        where: "h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE", date: "h.adjustment_date",
        filters: { status: ["h.status", "text"], item_id: ["l.item_id", "id"], warehouse_id: ["h.warehouse_id", "id"], adjustment_type: ["l.adjustment_type", "text"] },
        search: ["adjustment_no", "item_code", "item_name", "reason"], order: "adjustment_date DESC, stock_adjustment_id DESC, item_id",
        sql: ({ where }) => `
            SELECT h.*, l.item_id, l.quantity, l.adjustment_type, it.item_code, it.item_name, un.unit_name, wh.warehouse_name
              FROM stock_adjustment h JOIN stock_adjustment_items l ON l.stock_adjustment_id = h.stock_adjustment_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN warehouse_mst wh ON wh.warehouse_id = h.warehouse_id
             WHERE ${where}`,
    },

    // ---- Procurement -------------------------------------------------------
    "requisition-register": {
        module: "procurement", title: "Purchase Requisition Register", permissions: ["requisition:view"], dashboard: true,
        description: "One row per requested item.",
        columns: "requisition_id:id requisition_no requisition_date:date required_by:date project_id:id project_name item_id:id item_code item_name quantity:number unit_name status",
        totalsBy: ["status"],
        where: "h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE", date: "h.requisition_date",
        filters: { status: ["h.status", "text"], project_id: ["h.project_id", "id"], item_id: ["l.item_id", "id"] },
        search: ["requisition_no", "project_name", "item_code", "item_name"], order: "requisition_date DESC, requisition_id DESC, item_id",
        sql: ({ where }) => `
            SELECT h.*, l.item_id, l.quantity, it.item_code, it.item_name, un.unit_name, pr.project_name
              FROM purchase_requisitions h JOIN purchase_requisition_items l ON l.requisition_id = h.requisition_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN tbl_project pr ON pr.project_id = h.project_id
             WHERE ${where}`,
    },
    "po-pending-receipts": {
        module: "procurement", title: "Pending Purchase Order Receipts", permissions: ["purchase_order:view", "grn:view"], dashboard: true,
        description: "Open purchase order lines not fully received through approved GRNs.",
        columns: `purchase_order_id:id purchase_order_no purchase_order_date:date due_date:date party_id:id party_name project_id:id project_name item_id:id item_code item_name
            unit_name ordered_quantity:number received_quantity:number pending_quantity:number currency_code pending_amount:money:sum days_late:number status`,
        totalsBy: ["currency_code"],
        where: `h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE AND l.quantity > g.received
            AND h.status IN ('approved', 'sent', 'confirmed', 'processing', 'partially_received')`,
        date: "h.purchase_order_date",
        filters: { party_id: ["h.party_id", "id"], project_id: ["h.project_id", "id"], item_id: ["l.item_id", "id"], status: ["h.status", "text"] },
        search: ["purchase_order_no", "party_name", "item_code", "item_name"], order: "due_date NULLS LAST, purchase_order_id, item_id",
        sql: ({ where }) => `
            SELECT h.*, p.party_name, pr.project_name, l.item_id, it.item_code, COALESCE(it.item_name, l.description) AS item_name, un.unit_name,
                   l.quantity AS ordered_quantity, g.received AS received_quantity, l.quantity - g.received AS pending_quantity,
                   ${CURRENCY} AS currency_code, ROUND((l.quantity - g.received) * (COALESCE(l.total_rate, 0) - COALESCE(l.discount_flat, 0)) / NULLIF(l.quantity, 0), 2) AS pending_amount,
                   GREATEST(CURRENT_DATE - h.due_date, 0) AS days_late
              FROM tbl_purchase_orders h JOIN tbl_purchase_order_items l ON l.purchase_order_id = h.purchase_order_id
              CROSS JOIN LATERAL (
                SELECT COALESCE(SUM(gi.quantity), 0) AS received FROM goods_receipt_items gi JOIN goods_receipts gr ON gr.grn_id = gi.grn_id
                 WHERE gi.purchase_order_item_id = l.purchase_order_item_id AND gi.is_deleted = FALSE AND gr.is_deleted = FALSE AND gr.status = 'approved') g
              LEFT JOIN tbl_party p ON p.party_id = h.party_id
              LEFT JOIN tbl_project pr ON pr.project_id = h.project_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN currency_mst cur ON cur.currency_id = h.currency_id
             WHERE ${where}`,
    },
    "grn-register": {
        module: "procurement", title: "Goods Receipt (GRN) Register", permissions: ["grn:view"], dashboard: true,
        description: "One row per received item. Amount = quantity x GRN rate, in the purchase order's currency.",
        columns: `grn_id:id grn_no grn_date:date purchase_order_no party_id:id party_name project_id:id project_name warehouse_name item_id:id item_code item_name batch_no
            quantity:number unit_name currency_code rate:money amount:money:sum status`,
        totalsBy: ["currency_code", "status"],
        where: "h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE", date: "h.grn_date",
        filters: { status: ["h.status", "text"], project_id: ["h.project_id", "id"], party_id: ["po.party_id", "id"], warehouse_id: ["h.warehouse_id", "id"], item_id: ["l.item_id", "id"] },
        search: ["grn_no", "purchase_order_no", "party_name", "item_code", "item_name"], order: "grn_date DESC, grn_id DESC, item_id",
        sql: ({ where }) => `
            SELECT h.*, po.purchase_order_no, po.party_id, p.party_name, pr.project_name, wh.warehouse_name, l.item_id, it.item_code, it.item_name, ib.batch_no,
                   l.quantity, un.unit_name, ${CURRENCY} AS currency_code, l.rate, ROUND(l.quantity * l.rate, 2) AS amount
              FROM goods_receipts h JOIN goods_receipt_items l ON l.grn_id = h.grn_id
              JOIN tbl_purchase_orders po ON po.purchase_order_id = h.purchase_order_id
              LEFT JOIN tbl_party p ON p.party_id = po.party_id
              LEFT JOIN tbl_project pr ON pr.project_id = h.project_id
              LEFT JOIN warehouse_mst wh ON wh.warehouse_id = h.warehouse_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN item_batches ib ON ib.batch_id = l.batch_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
              LEFT JOIN currency_mst cur ON cur.currency_id = po.currency_id
             WHERE ${where}`,
    },
    "site-issue-register": {
        module: "procurement", title: "Site Issue Register", permissions: ["site_issue:view"], dashboard: true,
        description: "One row per item issued from a warehouse to a project site.",
        columns: "issue_id:id issue_no issue_date:date project_id:id project_name site_name warehouse_name item_id:id item_code item_name batch_no quantity:number unit_name status",
        totalsBy: ["status"],
        where: "h.company_id = $1 AND h.is_deleted = FALSE AND l.is_deleted = FALSE", date: "h.issue_date",
        filters: { status: ["h.status", "text"], project_id: ["h.project_id", "id"], site_id: ["h.site_id", "id"], warehouse_id: ["h.warehouse_id", "id"], item_id: ["l.item_id", "id"] },
        search: ["issue_no", "project_name", "item_code", "item_name"], order: "issue_date DESC, issue_id DESC, item_id",
        sql: ({ where }) => `
            SELECT h.*, pr.project_name, s.site_name, wh.warehouse_name, l.item_id, it.item_code, it.item_name, ib.batch_no, l.quantity, un.unit_name
              FROM site_issues h JOIN site_issue_items l ON l.issue_id = h.issue_id
              LEFT JOIN tbl_project pr ON pr.project_id = h.project_id
              LEFT JOIN tbl_project_sites s ON s.site_id = h.site_id
              LEFT JOIN warehouse_mst wh ON wh.warehouse_id = h.warehouse_id
              LEFT JOIN tbl_items it ON it.item_id = l.item_id
              LEFT JOIN item_batches ib ON ib.batch_id = l.batch_id
              LEFT JOIN units_of_measure un ON un.unit_id = l.unit_id
             WHERE ${where}`,
    },

    // ---- Projects ----------------------------------------------------------
    "project-summary": {
        module: "projects", title: "Project Summary", permissions: ["project:view"], dashboard: true,
        description: "Contract value, cost, billing and progress per project. Billing excludes draft and cancelled invoices and is net of credit notes.",
        columns: `project_id:id project_code project_name party_id:id party_name project_type manager_name start_date:date planned_end_date:date actual_end_date:date currency_code
            contract_value:money:sum budget_cost:money:sum actual_cost:money:sum cost_variance:money:sum billed_amount:money:sum received_amount:money:sum
            outstanding_amount:money:sum current_profit:money:sum progress_percent:number days_delayed:number status`,
        totalsBy: ["currency_code", "status"],
        where: "pr.company_id = $1 AND pr.is_deleted = FALSE", date: "pr.start_date",
        filters: { project_id: ["pr.project_id", "id"], party_id: ["pr.party_id", "id"], status: ["pr.status", "text"], project_type: ["pr.project_type", "text"], project_manager_id: ["pr.project_manager_id", "id"] },
        search: ["project_code", "project_name", "party_name"], order: "start_date DESC NULLS LAST, project_id DESC",
        sql: ({ where }) => `
            SELECT x.*, x.actual_cost - x.budget_cost AS cost_variance, x.contract_value - x.actual_cost AS current_profit
              FROM (
                SELECT pr.project_id, pr.project_code, pr.project_name, pr.party_id, p.party_name, pr.project_type, ${personName("u")} AS manager_name,
                       pr.start_date, pr.planned_end_date, pr.actual_end_date, ${CURRENCY} AS currency_code, pr.status, pr.progress_percent,
                       COALESCE(pr.contract_value, 0) AS contract_value,
                       COALESCE(NULLIF(c.budget, 0), pr.estimated_cost, 0) AS budget_cost, COALESCE(NULLIF(c.actual, 0), pr.actual_cost, 0) AS actual_cost,
                       b.billed AS billed_amount, b.received AS received_amount, b.outstanding AS outstanding_amount,
                       CASE WHEN pr.status = 'cancelled' THEN 0
                            ELSE GREATEST(CASE WHEN pr.status IN ('completed', 'closed') THEN pr.actual_end_date ELSE CURRENT_DATE END - pr.planned_end_date, 0) END AS days_delayed
                  FROM tbl_project pr
                  LEFT JOIN tbl_party p ON p.party_id = pr.party_id
                  LEFT JOIN users u ON u.user_id = pr.project_manager_id
                  LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id
                  LEFT JOIN (SELECT project_id, SUM(budget_amount) AS budget, SUM(actual_amount) AS actual FROM tbl_project_costs
                              WHERE company_id = $1 AND is_deleted = FALSE GROUP BY project_id) c ON c.project_id = pr.project_id
                  CROSS JOIN LATERAL (
                    SELECT COALESCE(SUM(COALESCE(d.total_amount, 0) - d.note_amount), 0) AS billed, COALESCE(SUM(d.settled_amount), 0) AS received,
                           COALESCE(SUM(d.outstanding_amount), 0) AS outstanding
                      FROM ${billSource(BILLS.sales)} WHERE d.project_id = pr.project_id AND ${liveBill(BILLS.sales)}) b
                 WHERE ${where}
              ) x`,
    },
    "project-cost": projectChild({
        title: "Project Cost by Category", permissions: ["project:view"], table: "tbl_project_costs", dashboard: true,
        description: "Budget against actual for material, labour, equipment, subcontract and other costs.",
        columns: "category currency_code budget_amount:money:sum actual_amount:money:sum variance:money:sum remarks",
        select: `, ${CURRENCY} AS currency_code, COALESCE(t.actual_amount, 0) - COALESCE(t.budget_amount, 0) AS variance`,
        joins: "LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id",
        totalsBy: ["currency_code", "category"], filters: { category: ["t.category", "text"] }, order: "project_name, project_id, category",
    }),
    "project-boq": projectChild({
        title: "BOQ Planned vs Consumed", permissions: ["project:view", "project_boq:view"], table: "tbl_project_boq_items",
        description: "Planned, consumed and remaining quantity per BOQ line.",
        columns: "boq_item_id:id boq_type item_id:id item_code item_name unit_name quantity:number consumed_quantity:number remaining_quantity:number consumed_percent:number currency_code unit_rate:money total_amount:money:sum",
        select: `, it.item_code, COALESCE(it.item_name, t.description) AS item_name, un.unit_name, ${CURRENCY} AS currency_code,
            t.quantity - COALESCE(t.consumed_quantity, 0) AS remaining_quantity, ROUND(100 * COALESCE(t.consumed_quantity, 0) / NULLIF(t.quantity, 0), 2) AS consumed_percent`,
        joins: `LEFT JOIN tbl_items it ON it.item_id = t.item_id LEFT JOIN units_of_measure un ON un.unit_id = t.unit_id
            LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id`,
        totalsBy: ["currency_code", "boq_type"], filters: { boq_type: ["t.boq_type", "text"], item_id: ["t.item_id", "id"] },
        search: ["item_code", "item_name"], order: "project_name, project_id, boq_item_id",
    }),
    "project-milestones": projectChild({
        title: "Project Milestones", permissions: ["project:view", "project_milestone:view"], table: "tbl_project_milestones", dashboard: true,
        description: "Milestones with payment amount and delay.",
        columns: "milestone_id:id milestone_name due_date:date completion_date:date payment_percent:number currency_code payment_amount:money:sum days_overdue:number status",
        select: `, ${CURRENCY} AS currency_code,
            CASE WHEN t.status IN ('completed', 'invoiced') THEN 0 ELSE GREATEST(CURRENT_DATE - t.due_date, 0) END AS days_overdue`,
        joins: "LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id",
        totalsBy: ["currency_code", "status"], date: "t.due_date", filters: { status: ["t.status", "text"] }, search: ["milestone_name"], order: "due_date NULLS LAST, milestone_id",
    }),
    "project-tasks": projectChild({
        title: "Project Tasks", permissions: ["project:view", "project_task:view"], table: "tbl_project_tasks", dashboard: true,
        description: "Tasks with owner, progress and delay.",
        columns: "task_id:id task_name site_name assigned_to_name start_date:date due_date:date priority progress_percent:number days_overdue:number status",
        select: `, s.site_name, ${personName("u")} AS assigned_to_name,
            CASE WHEN t.status IN ('completed', 'cancelled') THEN 0 ELSE GREATEST(CURRENT_DATE - t.due_date, 0) END AS days_overdue`,
        joins: "LEFT JOIN tbl_project_sites s ON s.site_id = t.site_id LEFT JOIN users u ON u.user_id = t.assigned_to",
        totalsBy: ["status"], date: "t.due_date",
        filters: { status: ["t.status", "text"], priority: ["t.priority", "text"], assigned_to: ["t.assigned_to", "id"], site_id: ["t.site_id", "id"] },
        search: ["task_name"], order: "due_date NULLS LAST, task_id",
    }),
    "project-dpr": projectChild({
        title: "Daily Progress Reports", permissions: ["project:view", "project_dpr:view"], table: "tbl_project_dpr",
        description: "Daily site progress, latest first.",
        columns: "dpr_id:id report_date:date site_name weather manpower_count:number equipment_used work_completed material_used material_shortage issues safety_issues progress_percent:number submitted_by_name",
        select: `, s.site_name, ${personName("u")} AS submitted_by_name`,
        joins: "LEFT JOIN tbl_project_sites s ON s.site_id = t.site_id LEFT JOIN users u ON u.user_id = t.submitted_by",
        date: "t.report_date", filters: { site_id: ["t.site_id", "id"] }, order: "report_date DESC, dpr_id DESC",
    }),

    // ---- Manpower and equipment --------------------------------------------
    "manpower-cost": {
        ...projectChild({
            title: "Manpower Cost", permissions: ["manpower_log:view"], table: "tbl_project_manpower_log", dashboard: true,
            description: "Logged labour per project, trade and day.",
            columns: "manpower_log_id:id log_date:date site_name trade_name subcontractor_name headcount:number regular_hours:number overtime_hours:number total_man_hours:number:sum rate_per_hour:money currency_code total_cost:money:sum",
            select: `, s.site_name, tr.trade_name, sp.party_name AS subcontractor_name, t.headcount * (t.regular_hours + t.overtime_hours) AS total_man_hours, ${CURRENCY} AS currency_code`,
            joins: `LEFT JOIN tbl_project_sites s ON s.site_id = t.site_id LEFT JOIN labour_trade_mst tr ON tr.trade_id = t.trade_id
                LEFT JOIN tbl_party sp ON sp.party_id = t.subcontractor_id LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id`,
            totalsBy: ["currency_code", "trade_name"], date: "t.log_date",
            filters: { site_id: ["t.site_id", "id"], trade_id: ["t.trade_id", "id"], party_id: ["t.subcontractor_id", "id"] },
            search: ["trade_name", "subcontractor_name"], order: "log_date DESC, manpower_log_id DESC",
        }),
        module: "site",
    },
    "equipment-usage": {
        ...projectChild({
            title: "Equipment Usage and Cost", permissions: ["equipment_log:view"], table: "tbl_project_equipment_log", dashboard: true,
            description: "Logged equipment hours, fuel and cost per project and day.",
            columns: "equipment_log_id:id log_date:date site_name equipment_id:id equipment_code equipment_name equipment_type ownership operator_name hours_used:number:sum rate_per_hour:money currency_code fuel_cost:money:sum total_cost:money:sum",
            select: `, s.site_name, eq.equipment_code, eq.equipment_name, eq.equipment_type, eq.ownership, ${CURRENCY} AS currency_code`,
            joins: `LEFT JOIN tbl_project_sites s ON s.site_id = t.site_id LEFT JOIN equipment_mst eq ON eq.equipment_id = t.equipment_id
                LEFT JOIN currency_mst cur ON cur.currency_id = pr.currency_id`,
            totalsBy: ["currency_code", "equipment_name"], date: "t.log_date",
            filters: { site_id: ["t.site_id", "id"], equipment_id: ["t.equipment_id", "id"], equipment_type: ["eq.equipment_type", "text"], ownership: ["eq.ownership", "text"] },
            search: ["equipment_code", "equipment_name", "operator_name"], order: "log_date DESC, equipment_log_id DESC",
        }),
        module: "site",
    },
    "equipment-list": {
        module: "site", title: "Equipment Register", permissions: ["equipment:view"], dashboard: true,
        description: "Owned and rented equipment with rates and status.",
        columns: "equipment_id:id equipment_code equipment_name equipment_type ownership vendor_name rate_per_hour:money rate_per_day:money status",
        totalsBy: ["ownership", "status"],
        where: "eq.company_id = $1 AND eq.is_deleted = FALSE",
        filters: { status: ["eq.status", "text"], ownership: ["eq.ownership", "text"], equipment_type: ["eq.equipment_type", "text"], party_id: ["eq.vendor_id", "id"] },
        search: ["equipment_code", "equipment_name", "vendor_name"], order: "equipment_name, equipment_id",
        sql: ({ where }) => `SELECT eq.*, p.party_name AS vendor_name FROM equipment_mst eq LEFT JOIN tbl_party p ON p.party_id = eq.vendor_id WHERE ${where}`,
    },

    // ---- HR ----------------------------------------------------------------
    "employee-register": {
        module: "hr", title: "Employee Register", permissions: ["hr_employee:view"], scope: "e.employee_id", dashboard: true,
        description: "Employees with department, designation and service dates. No bank or identity details.",
        columns: "employee_id:id employee_code employee_name phone email department_name designation_name branch_name employee_category employment_type joining_date:date exit_date:date status",
        totalsBy: ["status"],
        where: "e.company_id = $1 AND e.is_deleted = FALSE", date: "e.joining_date",
        filters: {
            status: ["e.status", "text"], department_id: ["e.department_id", "id"], designation_id: ["e.designation_id", "id"], branch_id: ["e.branch_id", "id"],
            employee_category: ["e.employee_category", "text"], employment_type: ["e.employment_type", "text"],
        },
        search: ["employee_code", "employee_name", "phone", "email"], order: "employee_code",
        sql: ({ where }) => `
            SELECT e.employee_id, e.employee_code, ${personName("e")} AS employee_name, e.phone, e.email, dep.department_name, g.designation_name, b.branch_name,
                   e.employee_category, e.employment_type, e.joining_date, e.exit_date, e.status
              FROM hr_employees e
              LEFT JOIN departments dep ON dep.department_id = e.department_id
              LEFT JOIN designations g ON g.designation_id = e.designation_id
              LEFT JOIN branch_mst b ON b.branch_id = e.branch_id
             WHERE ${where}`,
    },
    "attendance-summary": {
        module: "hr", title: "Attendance Summary", permissions: ["hr_attendance:view"], scope: "e.employee_id", range: true,
        description: "Days present, on leave and absent per employee. Defaults to the current month up to today.",
        columns: "employee_id:id employee_code employee_name department_name present_days:number:sum leave_days:number:sum absent_days:number:sum late_marks:number:sum worked_hours:number:sum overtime_hours:number:sum",
        where: "e.company_id = $1 AND e.is_deleted = FALSE",
        filters: { employee_id: ["e.employee_id", "id"], department_id: ["e.department_id", "id"], branch_id: ["e.branch_id", "id"] },
        search: ["employee_code", "employee_name"], order: "employee_code",
        sql: ({ where, from, to }) => {
            const end = `COALESCE(${to}::date, CURRENT_DATE)`;
            const start = `COALESCE(${from}::date, date_trunc('month', ${end})::date)`;
            return `
            SELECT e.employee_id, e.employee_code, ${personName("e")} AS employee_name, dep.department_name,
                   COALESCE(SUM(a.present_fraction), 0) AS present_days, COALESCE(SUM(a.leave_fraction), 0) AS leave_days,
                   COUNT(*) FILTER (WHERE a.day_type = 'working' AND a.paid_fraction = 0) AS absent_days,
                   COUNT(*) FILTER (WHERE a.is_late) AS late_marks,
                   ROUND(COALESCE(SUM(a.worked_minutes), 0) / 60.0, 2) AS worked_hours, ROUND(COALESCE(SUM(a.overtime_minutes), 0) / 60.0, 2) AS overtime_hours
              FROM hr_employees e
              LEFT JOIN hr_attendance a ON a.company_id = e.company_id AND a.employee_id = e.employee_id AND a.attendance_date BETWEEN ${start} AND ${end}
              LEFT JOIN departments dep ON dep.department_id = e.department_id
             WHERE ${where} AND e.joining_date <= ${end} AND (e.exit_date IS NULL OR e.exit_date >= ${start})
             GROUP BY e.employee_id, dep.department_name`;
        },
    },
    "leave-register": employeeRows({
        title: "Leave Register", permission: "hr_leave:view", table: "hr_leave_requests", dashboard: true,
        description: "Leave requests with type, days and decision. from / to filter the start date.",
        columns: "leave_id:id leave_type start_date:date end_date:date total_days:number:sum is_half_day reason status",
        select: ", lt.name AS leave_type", joins: "JOIN hr_leave_types lt ON lt.leave_type_id = t.leave_type_id",
        totalsBy: ["status"], date: "t.start_date", filters: { status: ["t.status", "text"], leave_type_id: ["t.leave_type_id", "id"] }, order: "start_date DESC, leave_id DESC",
    }),
    "leave-balance": employeeRows({
        title: "Leave Balance", permission: "hr_leave:view", table: "hr_leave_balances", where: " AND e.is_deleted = FALSE",
        description: "Opening, accrued, used and available leave per employee, type and leave year.",
        columns: "leave_year leave_type opening_days:number:sum accrued_days:number:sum adjusted_days:number:sum used_days:number:sum lapsed_days:number:sum available_days:number:sum",
        select: ", lt.name AS leave_type", joins: "JOIN hr_leave_types lt ON lt.leave_type_id = t.leave_type_id",
        totalsBy: ["leave_year", "leave_type"], filters: { year: ["t.leave_year", "int"], leave_type_id: ["t.leave_type_id", "id"] }, order: "leave_year DESC, employee_code, leave_type",
    }),
    "overtime-register": employeeRows({
        title: "Overtime Register", permission: "hr_overtime:view", table: "hr_overtime",
        description: "Overtime entries with approval status.",
        columns: "overtime_id:id work_date:date day_type hours:number:sum multiplier:number status remarks",
        totalsBy: ["status"], date: "t.work_date", filters: { status: ["t.status", "text"] }, order: "work_date DESC, employee_code",
    }),
    "timesheet-cost": employeeRows({
        title: "Employee Project Timesheets", permission: "hr_timesheet:view", table: "hr_timesheets",
        description: "Hours and cost booked by employees on projects.",
        columns: "timesheet_id:id work_date:date project_id:id project_name site_name regular_hours:number:sum overtime_hours:number:sum total_cost:money:sum status",
        select: ", pr.project_name, s.site_name", joins: "JOIN tbl_project pr ON pr.project_id = t.project_id LEFT JOIN tbl_project_sites s ON s.site_id = t.site_id",
        totalsBy: ["status"], date: "t.work_date", filters: { project_id: ["t.project_id", "id"], site_id: ["t.site_id", "id"], status: ["t.status", "text"] }, order: "work_date DESC, timesheet_id DESC",
    }),
    // Payroll is company-wide for anyone with hr_payroll:view, exactly like GET /api/hrms/payroll/:id.
    "payroll-register": employeeRows({
        title: "Payroll Register", permission: "hr_payroll:view", table: "hr_payroll_items", scoped: false, dashboard: true,
        description: "Salary per employee and month, cancelled runs excluded. from / to filter the start of the pay period.",
        columns: `payroll_id:id period payable_days:number lop_days:number overtime_hours:number gross_earnings:money:sum total_deductions:money:sum
            net_pay:money:sum employer_contributions:money:sum paid_amount:money:sum unpaid_amount:money:sum payment_status run_status`,
        select: ", to_char(r.period_start, 'YYYY-MM') AS period, r.status AS run_status, t.net_pay - t.paid_amount AS unpaid_amount",
        joins: "JOIN hr_payroll_runs r ON r.payroll_id = t.payroll_id", where: " AND r.status <> 'cancelled'",
        totalsBy: ["period", "run_status"], date: "r.period_start",
        filters: { year: ["r.period_year", "int"], month: ["r.period_month", "int"], payroll_id: ["t.payroll_id", "id"], status: ["r.status", "text"], payment_status: ["t.payment_status", "text"] },
        order: "period DESC, employee_code",
    }),
    "payroll-components": {
        module: "hr", title: "Payroll Components (PF, ESI, PT, TDS ...)", permissions: ["hr_payroll:view"],
        description: "Earnings, deductions and employer contributions per component and month, cancelled runs excluded.",
        columns: "period line_type code name employee_count:number amount:money:sum",
        totalsBy: ["period", "line_type"],
        where: "l.company_id = $1 AND r.status <> 'cancelled'", date: "r.period_start",
        filters: { year: ["r.period_year", "int"], month: ["r.period_month", "int"], line_type: ["l.line_type", "text"], code: ["l.code", "text"], status: ["r.status", "text"] },
        search: ["code", "name"], order: "period DESC, line_type, code",
        sql: ({ where }) => `
            SELECT to_char(r.period_start, 'YYYY-MM') AS period, l.line_type, l.code, l.name, COUNT(DISTINCT i.employee_id) AS employee_count, SUM(l.amount) AS amount
              FROM hr_payroll_item_lines l
              JOIN hr_payroll_items i ON i.payroll_item_id = l.payroll_item_id
              JOIN hr_payroll_runs r ON r.payroll_id = i.payroll_id
             WHERE ${where} GROUP BY 1, l.line_type, l.code, l.name`,
    },
    "loan-register": employeeRows({
        title: "Loans and Advances", permission: "hr_loan:view", table: "hr_loans", dashboard: true,
        description: "Employee loans and advances with the balance still to recover.",
        columns: "loan_id:id created_at:date loan_type principal:money:sum installment_amount:money recovered_amount:money:sum balance:money:sum status reason",
        select: ", CASE WHEN t.status = 'cancelled' THEN 0 ELSE t.principal - t.balance END AS recovered_amount",
        totalsBy: ["status"], date: "t.created_at::date", filters: { status: ["t.status", "text"], loan_type: ["t.loan_type", "text"] }, order: "created_at DESC, loan_id DESC",
    }),
    "exit-register": employeeRows({
        title: "Employee Exits", permission: "hr_exit:view", table: "hr_exits",
        description: "Resignations and other exits with settlement status.",
        columns: "exit_id:id exit_type request_date:date last_working_date:date notice_days:number reason status settlement_status",
        totalsBy: ["status"], date: "t.request_date", filters: { status: ["t.status", "text"], exit_type: ["t.exit_type", "text"] }, order: "request_date DESC, exit_id DESC",
    }),
};

const titleCase = (key) => key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// Expand the compact column strings once at load time.
for (const [key, def] of Object.entries(REPORTS)) {
    def.key = key;
    def.columns = words(def.columns).map((spec) => {
        const [name, type = "text", sum] = spec.split(":");
        return { key: name, label: titleCase(name), type, sum: sum === "sum" };
    });
    def.totalsBy ??= [];
    def.search ??= [];
    def.filters ??= {};
}

export const REPORT_MODULES = [...new Set(Object.values(REPORTS).map((r) => r.module))];
