const assert = require("node:assert/strict");
const { test } = require("node:test");

process.env.GREEN_GRIN_ADMIN_PIN = "test-pin";
process.env.SUPABASE_URL = "https://fixtures.example";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
const { handler } = require("../netlify/functions/portal-grin");
const origin = "https://www.greengrinlawns.com";
const headers = { "content-type": "application/json", origin };
const id = "a0000000-0000-4000-8000-000000000010";
const owner = (method, data) => ({ httpMethod: method, headers: { "x-admin-pin": "test-pin" }, body: JSON.stringify(data) });
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status });

test("website intake saves only a deduplicated request, and only the owner can view portal data", async t => {
  const writes = [];
  t.mock.method(global, "fetch", async (url, options) => {
    assert.match(url, /green_grin_jobs\?on_conflict=id$/);
    assert.equal(options.method, "POST");
    writes.push(JSON.parse(options.body));
    return reply(writes.length === 1 ? [writes[0]] : []);
  });
  const { default: intake, config } = await import("../netlify/functions/grin-website-intake.mjs");
  assert.equal(config.path, "/api/grin/website-inquiry");
  const make = (changes = {}, requestHeaders = headers) => new Request("https://portal.greengrinlawns.com" + config.path, {
    method: "POST", headers: requestHeaders,
    body: JSON.stringify({ name: "Example Customer", phone: "(208) 555-0100",
      city: "Boise", service: "Weekly mowing", status: "Scheduled", scheduled_date: "2026-01-01", ...changes })
  });
  assert.equal((await handler({ httpMethod: "GET", headers: {} })).statusCode, 401);
  const appOrigin = process.env.GRIN_APP_ORIGIN || "https://green-grin-assistant.netlify.app";
  const preflight = await handler({ httpMethod: "OPTIONS", headers: { origin: appOrigin } });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["Access-Control-Allow-Origin"], appOrigin);
  assert.equal((await handler({ httpMethod: "GET", headers: { origin: appOrigin } })).statusCode, 401);
  const denied = await handler({ httpMethod: "OPTIONS", headers: { origin: "https://unrelated.example" } });
  assert.equal(denied.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal((await intake(make({}, { ...headers, origin: "https://other.example" }))).status, 403);
  assert.equal((await intake(make({ phone: "invalid" }))).status, 400);
  for (let repeat = 0; repeat < 2; repeat++) {
    const response = await intake(make());
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { received: true });
  }
  assert.equal(writes.length, 2);
  assert.equal(writes[0].id, writes[1].id);
  assert.equal(writes[0].status, "New");
  assert.equal(writes[0].lead_source, "Grin website");
  assert.equal(writes[0].scheduled_date, undefined);
  assert.equal(writes[0].phone, "2085550100");
});

test("draft creation uses signed quote totals and blocks sending, deletes, and existing bills", async t => {
  const quote = { id, estimate_number: "EST-4", customer_name: "Example", project_title: "Garden clean-up",
    contract_template: "landscaping", approved_at: "2026-01-01T12:00:00Z",
    status: "Approved", subtotal: 100, discount: 10, tax_rate: 5, tax_amount: 4.5, total: 94.5 };
  let written;
  let existing = false;
  t.mock.method(global, "fetch", async (url, options) => {
    if (url.includes("/green_grin_estimates?")) return reply([quote]);
    if (url.includes("source_estimate_id=eq.")) return reply(existing ? [{ id: "existing", status: "Sent" }] : []);
    assert.match(url, /\?on_conflict=id$/);
    assert.equal(options.method, "POST");
    written = JSON.parse(options.body);
    return reply([{ ...written }]);
  });
  assert.equal((await handler({ httpMethod: "POST", headers: {}, body: "{}" })).statusCode, 401);
  assert.equal((await handler(owner("DELETE", { id }))).statusCode, 405);
  assert.equal((await handler(owner("POST", { action: "send", id }))).statusCode, 405);
  assert.equal((await handler(owner("POST", { action: "draft-invoice", id, expectedTotal: 10000 }))).statusCode, 409);
  assert.equal(written, undefined);
  const created = await handler(owner("POST", { action: "draft-invoice", id, status: "Sent", notify_customer: true }));
  assert.equal(created.statusCode, 200);
  assert.equal(written.status, "Draft");
  assert.equal(written.amount, 94.5);
  assert.equal(written.source_estimate_id, id);
  assert.equal(written.notify_customer, undefined);
  existing = true;
  const duplicate = JSON.parse((await handler(owner("POST", { action: "draft-invoice", id }))).body);
  assert.equal(duplicate.duplicate, true);
  existing = false;
  quote.deposit_amount = 20;
  assert.equal((await handler(owner("POST", { action: "draft-invoice", id }))).statusCode, 409);
  quote.deposit_amount = 0;
  quote.total = 95;
  assert.equal((await handler(owner("POST", { action: "draft-invoice", id }))).statusCode, 409);
});
