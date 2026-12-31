import test from 'node:test';
import assert from 'node:assert/strict';
import { addParty, resolveAddressGstNo, resolvePartySeriesDocumentType, UpdateParty } from '../services/partyService.js';
import { adminPool } from '../config/adminDb.js';
import { evictCompanyPool } from '../config/companyPoolManager.js';
import { encrypt } from '../utils/crypto.js';

test('maps customer party type to the customer document series', () => {
  assert.equal(resolvePartySeriesDocumentType('CUSTOMER'), 2);
});

test('maps vendor party type to the vendor document series', () => {
  assert.equal(resolvePartySeriesDocumentType('VENDOR'), 3);
});

test('rejects unsupported party types', () => {
  assert.throws(() => resolvePartySeriesDocumentType('OTHER'), /Unsupported party type/i);
});

test('customer/vendor endpoints also act on BOTH parties', async () => {
  const { matchingPartyTypes } = await import('../services/partyService.js');
  assert.deepEqual(matchingPartyTypes('customer'), ['CUSTOMER', 'BOTH']);
  assert.deepEqual(matchingPartyTypes('VENDOR'), ['VENDOR', 'BOTH']);
  assert.deepEqual(matchingPartyTypes('BOTH'), ['BOTH']);
});

test('a blank GST number on a billing address falls back to the party GST number', () => {
  const party = '24AAAAA0000A1Z5';
  assert.equal(resolveAddressGstNo({ address_type: 'billing' }, party), party);
  assert.equal(resolveAddressGstNo({ address_type: 'billing', gst_no: '  ' }, party), party);
  assert.equal(resolveAddressGstNo({ address_type: 'both', gst_no: null }, party), party);
  assert.equal(resolveAddressGstNo({ address_type: 'billing', gst_no: ' 27BBBBB0000B1Z5 ' }, party), '27BBBBB0000B1Z5');
  assert.equal(resolveAddressGstNo({ address_type: 'shipping', gst_no: '' }, party), null);
  assert.equal(resolveAddressGstNo({ address_type: 'shipping', gst_no: '27BBB' }, party), '27BBB');
  assert.equal(resolveAddressGstNo({ address_type: 'billing' }, ''), null);
});

test('creating and updating a party saves the resolved GST number on each address', async () => {
  const companyId = 987654322;
  const originalQuery = adminPool.query;
  adminPool.query = async () => ({ rows: [{
    company_id: companyId, db_name: 'crm_party_test', db_host: 'localhost', db_port: 5432,
    db_username: encrypt('u'), db_password: encrypt('p'), status: 'active', is_deleted: false,
  }] });

  // Returns the column -> value pairs each address statement would write.
  const written = [];
  const client = { query: async (sql, params = []) => {
    if (/INSERT INTO tbl_party_addresses/.test(sql)) {
      const columns = sql.match(/tbl_party_addresses\s*\(([^)]*)\)/)[1].split(',').map((c) => c.trim());
      const slots = sql.match(/VALUES\s*\(([^)]*)\)/)[1].split(',').map((s) => Number(s.trim().slice(1)));
      assert.equal(columns.length, slots.length);
      assert.equal(params.length, slots.length);
      written.push(Object.fromEntries(columns.map((c, i) => [c, params[slots[i] - 1]])));
      return { rowCount: 1, rows: [written.at(-1)] };
    }
    if (/UPDATE tbl_party_addresses SET address_type/.test(sql)) {
      written.push(Object.fromEntries([...sql.matchAll(/(\w+) = \$(\d+)/g)].map(([, c, n]) => [c, params[n - 1]])));
      return { rowCount: 1, rows: [written.at(-1)] };
    }
    if (/SELECT address_id/.test(sql)) return { rowCount: 1, rows: [{ address_id: 9 }] };
    if (/(INSERT INTO|UPDATE) tbl_party\s/.test(sql)) return { rowCount: 1, rows: [{ party_id: 1, gst_no: '24AAA' }] };
    if (/FROM document_series/.test(sql)) return { rowCount: 1, rows: [{ sequence_id: 1, current_number: 0 }] };
    return { rowCount: 0, rows: [] };
  } };

  try {
    const addresses = [
      { address_id: 9, address_type: 'billing', gst_no: '', pincode: '1' },
      { address_type: 'billing', gst_no: '27BBB', pincode: '2' },
      { address_type: 'shipping', pincode: '3' },
    ];
    const data = { party_type: 'VENDOR', party_name: 'Acme', gst_no: '24AAA', addresses };
    await addParty(data, companyId, 5, null, { client });
    await UpdateParty(1, data, companyId, 5, null, { client });
    const expected = [['1', '24AAA'], ['2', '27BBB'], ['3', null]];
    assert.deepEqual(written.map((w) => [w.pincode, w.gst_no]), [...expected, ...expected]);
    assert.equal(written[3].address_id, 9);
    assert.ok(written.every((w) => w.company_id === companyId));
  } finally {
    await evictCompanyPool(companyId);
    adminPool.query = originalQuery;
  }
});
