const assert = require("node:assert/strict");

process.env.GREEN_GRIN_INVOICE_FROM = "Green Grin Lawn & Landscape <ken@greengrinlawns.com>";
process.env.GREEN_GRIN_PORTAL_URL = "https://portal.greengrinlawns.com/portal/";
process.env.GREEN_GRIN_ADMIN_PIN = "preview-test-pin";
process.env.SUPABASE_URL = "https://example.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "preview-test-key";

const { handler, _test: { invoicePayload, invoiceEmailPayload, escapeHtml } } = require("../netlify/functions/portal-invoices.js");

assert.equal(escapeHtml('<script>"test"</script>'), "&lt;script&gt;&quot;test&quot;&lt;/script&gt;");

const payload = invoiceEmailPayload({
  customer_name: "Ken <Owner>",
  email: "customer@example.com",
  amount: 119,
  due_date: "2026-08-15",
  service_line: "Fresh Grin",
  service_address: "123 Green Way, Caldwell, ID",
  project_scope: "Install 3 tons of <river rock>\nFinal cleanup included.",
  notes: "Monthly mowing"
});

assert.equal(payload.from, "Green Grin Lawns <ken@greengrinlawns.com>");
assert.deepEqual(payload.to, ["customer@example.com"]);
assert.match(payload.subject, /\$119\.00/);
assert.match(payload.text, /View your invoice: https:\/\/portal\.greengrinlawns\.com\/portal\//);
assert.match(payload.html, /Ken &lt;Owner&gt;/);
assert.match(payload.html, /123 Green Way/);
assert.match(payload.html, /Install 3 tons of &lt;river rock&gt;/);
assert.match(payload.html, /green-grin-logo\.png/, "Invoice email should include the Green Grin logo.");
assert.match(payload.text, /Project scope:/);
assert.doesNotMatch(payload.html, /Ken <Owner>/);

const calculated = invoicePayload({
  customer_name: "Test Customer",
  status: "Draft",
  discount: 5,
  tax_rate: 6,
  line_items: [
    { description: "Monthly mowing", category: "Service", quantity: 1, unit: "visit", rate: 100, service_date: "2027-03-28" },
    { description: "Weed spray", category: "Spray", quantity: 12, unit: "oz", rate: 0.5, service_date: "2027-02-30" }
  ]
});
assert.equal(calculated.subtotal, 106);
assert.equal(calculated.tax_amount, 6.06);
assert.equal(calculated.amount, 107.06);
assert.equal(calculated.line_items[1].amount, 6);
assert.equal(calculated.line_items[0].service_date, "2027-03-28");
assert.equal(calculated.line_items[1].service_date, "");

const project = invoicePayload({
  customer_name: "One-time Customer",
  service_address: "456 Rock Road",
  project_scope: "Remove old mulch and install decorative rock.",
  source_estimate_id: "8e38cd3a-471f-44ce-99b2-ae93be297dc4",
  source_estimate_number: "EST-ROCK-1",
  line_items: [{ description: "Decorative rock", quantity: 3, unit: "ton", rate: 275, unit_cost: 140, markup_percent: 96.4 }]
});
assert.equal(project.service_address, "456 Rock Road");
assert.equal(project.project_scope, "Remove old mulch and install decorative rock.");
assert.equal(project.amount, 825);
assert.equal(project.source_estimate_number, "EST-ROCK-1");
assert.equal("unit_cost" in project.line_items[0], false);
assert.equal("markup_percent" in project.line_items[0], false);

const projectEmail = invoiceEmailPayload(project);
assert.match(projectEmail.html, /<th[^>]*>Description<\/th><th[^>]*>Amount<\/th>/);
assert.doesNotMatch(projectEmail.html, />Quantity<\/th>/);
assert.doesNotMatch(projectEmail.html, />Rate<\/th>/);
assert.match(projectEmail.text, /Decorative rock: \$825\.00/);
assert.doesNotMatch(projectEmail.text, /3 ton/);

const receiptEmail = invoiceEmailPayload({ ...project, status: "Paid" }, { receipt: true });
assert.match(receiptEmail.subject, /payment receipt/i);
assert.match(receiptEmail.text, /Status: Paid/);

for (const file of ["admin/index.html", "portal/index.html"]) {
  const html = require("fs").readFileSync(file, "utf8");
  assert.ok(html.includes('notify_customer: nextStatus === "Paid"'), `${file} must request a receipt when an invoice is marked paid.`);
  assert.ok(html.includes("Invoice closed and moved to paid."), `${file} must clearly confirm closeout.`);
  assert.ok(html.includes('$("#paid-invoice-archive").open = false'), `${file} must close the paid archive after closeout.`);
  assert.match(html, /class="invoice-item-service-date" type="date"/);
  assert.match(html, /service_date: row\.querySelector\("\.invoice-item-service-date"\)\?\.value/);
}

async function checkPrintPreview() {
  const saved = {
    ...project,
    id: "12345678-test",
    status: "Sent",
    sent_at: "2027-04-02T01:00:00Z",
    service_line: "Landscape maintenance",
    line_items: Array.from({ length: 50 }, (_, index) => ({
      description: `Visit ${index + 1}`, service_date: "2027-03-28", quantity: 1, rate: 16.5
    })),
    notes: "Start of notes.\n" + "Long invoice note. ".repeat(120) + "End of notes."
  };
  const realFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url, method: options.method });
    return { ok: true, json: async () => [saved] };
  };
  const preview = (body, authenticated = true) => handler({
    httpMethod: "POST", rawQuery: "preview=1", body: JSON.stringify(body),
    headers: authenticated ? { "x-admin-pin": "preview-test-pin" } : {}
  });
  try {
    assert.equal((await preview({ id: saved.id }, false)).statusCode, 401);
    assert.equal(requests.length, 0);
    const result = await preview({ id: saved.id });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers["Cache-Control"], "private, no-store");
    const { attachment } = JSON.parse(result.body);
    assert.deepEqual(attachment, invoiceEmailPayload(saved).attachments[0]);
    const pdf = Buffer.from(attachment.content, "base64").toString("ascii");
    assert.match(pdf, /Visit 50/);
    assert.match(pdf, /End of notes\./);
    assert.match(pdf, /March 28, 2027/);
    assert.match(pdf, /April 1, 2027/);
    assert.match(pdf, /\/Type \/Pages .*?\/Count [2-9]/);
    assert.equal((await preview({ id: saved.id, receipt: true })).statusCode, 409);
    saved.status = "Paid";
    saved.payment_confirmed_at = "2027-04-08T19:00:00Z";
    const receipt = JSON.parse((await preview({ id: saved.id, receipt: true })).body).attachment;
    const emailedReceipt = invoiceEmailPayload(saved, { receipt: true });
    assert.deepEqual(receipt, emailedReceipt.attachments[0]);
    assert.match(emailedReceipt.text, /Invoice date: April 1, 2027/);
    assert.match(emailedReceipt.text, /Payment date: April 8, 2027/);
    assert.match(emailedReceipt.html, /Payment date:<\/strong> April 8, 2027/);
    assert.match(emailedReceipt.html, /Visit 50<br><span[^>]*>March 28, 2027/);

    const draft = await preview({ draft: { id: saved.id, line_items: calculated.line_items, discount: 5, tax_rate: 6 } });
    assert.equal(draft.statusCode, 200, draft.body);
    assert.match(Buffer.from(JSON.parse(draft.body).attachment.content, "base64").toString("ascii"), /\$107\.06/);
    const unsaved = await preview({ draft: { amount: 100 } });
    assert.equal(unsaved.statusCode, 200);
    assert.ok(requests.every(({ url, method }) => url.includes("/rest/v1/green_grin_invoices?") && !method),
      "Preview may read the invoice but must never save it or send a notification.");
  } finally {
    global.fetch = realFetch;
  }
}

checkPrintPreview().then(() => console.log("Invoice email and print preview tests passed.")).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
