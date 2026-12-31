import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";

import { buildPartyExport, buildPartyTemplate, parsePartyFile, validatePartyRows } from "../services/partyImportService.js";

const masters = {
  currencies: [{ currency_id: 1, currency_code: "INR", currency_name: "Indian Rupee", status: "active" }],
  countries: [
    { country_id: 1, country_name: "India", country_code: "IN", status: "active" },
    { country_id: 2, country_name: "Nepal", country_code: "NP", status: "active" },
  ],
  states: [
    { state_id: 7, state_name: "Gujarat", state_code: "GJ", country_id: 1, status: "active" },
    { state_id: 8, state_name: "Maharashtra", state_code: "MH", country_id: 1, status: "active" },
  ],
  cities: [
    { city_id: 70, city_name: "Surat", state_id: 7, status: "active" },
    { city_id: 80, city_name: "Pune", state_id: 8, status: "active" },
  ],
  parties: [{ party_id: 5, party_code: "CUST00001", party_name: "Acme Ltd", gst_no: "24AAA" }],
};

const row = (rowNumber, values) => ({ rowNumber, values: { party_name: `Party ${rowNumber}`, ...values } });
const messages = (errors) => errors.map((e) => `${e.row}|${e.column}|${e.message}`);
const csv = (text) => parsePartyFile(Buffer.from(text), { fileName: "customers.csv", partyType: "CUSTOMER" });

test("a CSV file imports many parties with address and contact", async () => {
  const parsed = await csv(
    "Party Name,Phone,Currency,Opening Balance,Address Line 1,City,Pincode,Contact Phone,Colour\r\n"
    + "\"Shah, Sons & Co\",09876543210,inr,\"-1,250.505\",Ring Road,surat,395002,0261-123,red\r\n"
    + "Steel Mart,,,,,,,,\r\n"
  );
  assert.deepEqual(parsed.unknownHeaders, ["Colour"]);
  const { creates, errors } = validatePartyRows(parsed.rows, masters);
  assert.deepEqual(errors, []);

  const [first, second] = creates;
  assert.equal(first.party.party_name, "Shah, Sons & Co");
  assert.equal(first.party.phone, "09876543210"); // leading zero kept
  assert.equal(first.party.opening_balance, -1250.51);
  assert.equal(first.party.currency_id, 1);
  assert.equal(first.address.address_type, "both");
  // the city brings its state and country
  assert.deepEqual([first.address.city_id, first.address.state_id, first.address.country_id], [70, 7, 1]);
  assert.deepEqual(first.contact, { name: "Shah, Sons & Co", email: null, phone: "0261-123" });
  assert.equal(second.party.party_name, "Steel Mart");
  assert.equal(second.address, null);
  assert.equal(second.contact, null);
});

test("every invalid cell is reported with its row and column", () => {
  const { creates, errors } = validatePartyRows([
    row(2, { email: "nope", phone: "9.87E+09", address_type: "Home" }),
    row(3, { party_name: " ", opening_balance: "abc" }),
    row(4, { state_id: "GJ", city_id: "Pune", currency_id: "XYZ" }),
    row(5, { country_id: "Nepal", city_id: "Surat" }),
    row(6, { country_id: "Atlantis", state_id: "GJ", city_id: "Surat" }),
    row(7, { gst_no: { error: "#REF!" }, party_name: "x".repeat(201) }),
  ], masters);
  assert.equal(creates.length, 0);
  assert.deepEqual(messages(errors), [
    "2|Phone|may contain only digits, spaces and + - ( ) . , / (format the column as Text in Excel)",
    "2|Email|is not a valid email address",
    "2|Address Type|must be one of: Billing, Shipping, Both",
    "3|Party Name|is required",
    "3|Opening Balance|must be a number (got 'abc')",
    "4|Currency|Currency 'XYZ' was not found in the master",
    "4|City|City 'Pune' does not belong to the selected State",
    "5|City|City 'Surat' does not belong to the selected Country",
    "6|Country|Country 'Atlantis' was not found in the master",
    "7|Party Name|must be at most 200 characters",
    "7|GST No|contains a formula error (#REF!)",
  ]);
});

test("duplicates are matched by name, unless the GST numbers differ", () => {
  const { creates, errors } = validatePartyRows([
    row(2, { party_name: "Acme Ltd", gst_no: "27BBB" }),
    row(3, { party_name: "ACME  ltd" }), // no GST number: cannot be told apart
    row(4, { party_name: "New Co" }),
    row(5, { party_name: "new co" }),
  ], masters);
  assert.deepEqual(creates.map((c) => c.rowNumber), [2, 4]);
  assert.deepEqual(messages(errors), [
    "3|Party Name|'ACME ltd' is repeated in the file (first used on row 2)",
    "3|Party Name|'ACME ltd' already exists (code CUST00001)",
    "5|Party Name|'new co' is repeated in the file (first used on row 4)",
  ]);
});

test("a filled-in template imports; other sheets with data are reported", async () => {
  const read = async (wb) => parsePartyFile(Buffer.from(await wb.xlsx.writeBuffer()), { partyType: "VENDOR" });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await buildPartyTemplate({ masters }));
  await assert.rejects(read(workbook), { status: 400, message: /no vendor rows/ });

  const sheet = workbook.getWorksheet("Parties");
  const headers = sheet.getRow(1).values;
  assert.equal(headers[1], "Party Name *");
  assert.ok(!headers.some((h) => /^(Party Type|Status)/.test(h)));
  sheet.getCell("A2").value = "Steel Mart";
  sheet.getCell("B2").value = 9876543210;
  sheet.getCell("C2").value = { text: "a@b.in", hyperlink: "mailto:a@b.in" };
  workbook.addWorksheet("Old vendors").addRow(["x"]);
  const parsed = await read(workbook);
  assert.deepEqual(parsed.ignoredSheets, ["Old vendors"]);
  const { creates, errors } = validatePartyRows(parsed.rows, masters);
  assert.deepEqual(errors, []);
  assert.equal(creates[0].party.phone, "9876543210");
  assert.equal(creates[0].party.email, "a@b.in");
});

test("an exported file has every address and contact and can be imported elsewhere", async () => {
  const buffer = await buildPartyExport({ parties: [
    {
      party_code: "VEND00001", party_name: "Steel Mart", phone: "0987", opening_balance: "-10.50", currency_id: "INR",
      addresses: [
        { address_type: "both", address_line1: "Road 1", country_id: "India", state_id: "Gujarat", city_id: "Surat", pincode: "395002" },
        { address_type: "shipping", address_line1: "Road 2" },
      ],
      contacts: [{ contact_name: "Raj", contact_phone: "0123" }, { contact_name: "Mia" }],
    },
    { party_code: "VEND00002", party_name: "Bare", opening_balance: "0.00", addresses: [], contacts: [] },
  ] });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  assert.deepEqual(workbook.worksheets.map((s) => s.name), ["Parties", "Other Addresses", "Other Contacts"]);
  assert.deepEqual(workbook.getWorksheet("Other Addresses").getRow(2).values.slice(1, 4), ["VEND00001", "Steel Mart", "Shipping"]);
  assert.deepEqual(workbook.getWorksheet("Other Contacts").getRow(2).values.slice(1, 4), ["VEND00001", "Steel Mart", "Mia"]);

  const parsed = await parsePartyFile(buffer, { partyType: "VENDOR" });
  assert.deepEqual(parsed.unknownHeaders, ["Party Code"]);
  const { creates, errors } = validatePartyRows(parsed.rows, masters);
  assert.deepEqual(errors, []);
  assert.equal(creates.length, 2);
  assert.equal(creates[0].party.phone, "0987");
  assert.equal(creates[0].party.opening_balance, -10.5);
  assert.equal(creates[0].address.city_id, 70);
  assert.equal(creates[0].contact.name, "Raj");
  assert.equal(creates[1].address, null);
});

test("the address GST number is imported and exported separately from the party's", async () => {
  const parsed = await csv("Party Name,GST No,Address GST No\r\nAcme West,24AAA,27BBB\r\n");
  assert.deepEqual(parsed.unknownHeaders, []);
  const { creates, errors } = validatePartyRows(parsed.rows, masters);
  assert.deepEqual(errors, []);
  assert.equal(creates[0].party.gst_no, "24AAA");
  assert.equal(creates[0].address.gst_no, "27BBB");

  const buffer = await buildPartyExport({ parties: [
    { party_code: "C1", party_name: "Acme West", gst_no: "24AAA", addresses: [{ address_type: "billing", address_gst_no: "27BBB" }], contacts: [] },
  ] });
  const again = validatePartyRows((await parsePartyFile(buffer, { partyType: "CUSTOMER" })).rows, masters);
  assert.equal(again.creates[0].party.gst_no, "24AAA");
  assert.equal(again.creates[0].address.gst_no, "27BBB");
});
