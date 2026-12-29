-- 012_active_serial_no_unique.sql
--
-- Serial numbers / codes must be unique among ACTIVE rows only, so the number of
-- a soft-deleted record can be used again. For each column below this replaces the
-- full UNIQUE constraint with a partial unique index (WHERE is_deleted = FALSE).
-- sql/02_company_db_schema.sql already does this for newly provisioned companies.
--
-- The constraint is looked up by column, because its generated name can differ.
-- Idempotent: safe to run any number of times (npm run hrms:migrate runs it).

DO $$
DECLARE
    t record;
    c record;
BEGIN
    FOR t IN
        SELECT * FROM (VALUES
            ('tbl_items',             'item_code'),
            ('stock_transfer',        'transfer_no'),
            ('stock_adjustment',      'adjustment_no'),
            ('tbl_party',             'party_code'),
            ('purchase_requisitions', 'requisition_no'),
            ('goods_receipts',        'grn_no'),
            ('site_issues',           'issue_no'),
            ('tbl_invoice',           'invoice_no'),
            ('tbl_purchase_invoices', 'pi_no'),
            ('credit_notes',          'credit_note_no'),
            ('debit_notes',           'debit_note_no'),
            ('tbl_sales_order',       'sales_order_no'),
            ('tbl_purchase_orders',   'purchase_order_no'),
            ('tbl_quotation',         'quotation_no'),
            ('tbl_proforma',          'proforma_no'),
            ('tbl_delivery_challan',  'delivery_challan_no'),
            ('tbl_lead',              'lead_no'),
            ('tbl_enquiry',           'enquiry_no'),
            ('equipment_mst',         'equipment_code'),
            ('tbl_project',           'project_code')
        ) AS v(tbl, col)
    LOOP
        CONTINUE WHEN to_regclass(t.tbl) IS NULL; -- older company without this module

        FOR c IN
            SELECT con.conname
              FROM pg_constraint con
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attname = t.col
             WHERE con.conrelid = to_regclass(t.tbl) AND con.contype = 'u'
               AND con.conkey = ARRAY[a.attnum]
        LOOP
            EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t.tbl, c.conname);
        END LOOP;

        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (%I) WHERE is_deleted = FALSE',
                       'idx_' || t.col || '_active', t.tbl, t.col);
    END LOOP;
END $$;
