const fs = require("node:fs");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createAutomation } = require("../netlify/lib/grin-automation");

const baseTime = Date.parse("2026-12-09T19:00:00Z");
const request = { requestId: "c59a36ec-c45e-443d-b940-077b25f15452", to: "parts@example.test",
  subject: "Request for gravel pricing", message: "Please send availability and delivery rates for three yards of gravel." };
const quarter = 15 * 60000;
const databaseUrl = "https://db.example/";
function fixtures() {
  let clock = baseTime;
  const rows = new Map();
  const database = async (path, options = {}) => {
    const query = new URL(path, databaseUrl).searchParams;
    const method = options.method || "GET";
    if (method === "POST") {
      const existing = rows.get(options.body.id);
      if (existing && options.prefer?.includes("ignore-duplicates")) return [];
      const row = { created_at: new Date(clock).toISOString(), twilio_sid: null, ...existing, ...options.body };
      rows.set(row.id, row);
      return [structuredClone(row)];
    }
    const selected = [...rows.values()].filter(row => [...query].every(([key, filter]) => {
      if (["select", "order", "limit"].includes(key)) return true;
      if (filter.startsWith("eq.")) return row[key] === filter.slice(3);
      if (filter.startsWith("in.(")) return filter.slice(4, -1).split(",").includes(row[key]);
      if (filter.startsWith("like.")) return row[key].startsWith(filter.slice(5, -1));
      if (filter.startsWith("gte.")) return row[key] >= filter.slice(4);
      if (filter === "is.null") return row[key] == null;
      throw new Error("Unhandled filter " + key + " " + filter);
    })).slice(0, Number(query.get("limit") || 100));
    if (method === "PATCH") for (const row of selected) Object.assign(row, options.body);
    return structuredClone(selected);
  };
  return { rows, database, advance: value => { clock += value; }, now: () => clock };
}
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });

test("background worker sends exactly the approved inquiry across concurrent workers", async () => {
  const data = fixtures();
  const sent = [];
  const start = () => createAutomation(data.database, { now: data.now, mailKey: "fake",
    fetcher: async (url, options) => {
      sent.push({ url, options });
      return response({ id: "test-provider-receipt" });
    } });
  const first = start();
  const approved = await first.addInquiry(request);
  assert.equal(approved.status, "queued");
  assert.equal(sent.length, 0);
  assert.equal((await first.addInquiry(request)).id, approved.id);
  await assert.rejects(first.addInquiry({ ...request, message: "different" }), /earlier version/);
  await Promise.all([start().tick(), start().tick()]);
  const status = await first.readStatus();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.resend.com/emails");
  assert.deepEqual(JSON.parse(sent[0].options.body).to, [request.to]);
  assert.equal(JSON.parse(sent[0].options.body).text, request.message);
  assert.equal(status.jobs[0].status, "accepted");
  assert.equal(status.jobs[0].receipt, "test-provider-receipt");
  assert.equal(status.lastRun, new Date(baseTime).toISOString());
});

test("recoverable send retries keep the same provider key, cancellations never send", async () => {
  const data = fixtures();
  const keys = [];
  const automation = createAutomation(data.database, { now: data.now, mailKey: "fake",
    fetcher: async (_, options) => {
      keys.push(options.headers["Idempotency-Key"]);
      return keys.length === 1 ? response({}, 503) : response({ id: "test-receipt" });
    } });
  const cancelled = await automation.addInquiry({ ...request, requestId: "87be5af7-1c1a-4979-909b-8078423d0078" });
  await automation.cancel(cancelled.id);
  await automation.addInquiry(request);
  await automation.tick();
  assert.equal((await automation.readStatus()).jobs.find(row => row.status === "queued").attempt, 1);
  await automation.tick();
  assert.equal(keys.length, 1);
  data.advance(quarter);
  await automation.tick();
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  const result = await automation.readStatus();
  assert.equal(result.jobs.filter(row => row.status === "cancelled").length, 1);
  assert.equal(result.jobs.filter(row => row.status === "accepted").length, 1);
});

test("old uncertain inquiries go to review instead of being sent again", async () => {
  const data = fixtures();
  const automation = createAutomation(data.database, { now: data.now, mailKey: "fake",
    fetcher: async () => assert.fail("An expired job must avoid outbound delivery.") });
  await automation.addInquiry(request);
  data.advance(21 * 60 * 60000);
  await automation.tick();
  assert.equal((await automation.readStatus()).jobs[0].status, "review");
});

test("briefing refreshes without portal use and draft opt-in applies only to new approvals", async () => {
  const data = fixtures();
  const drafts = [];
  const start = () => createAutomation(data.database, {
    now: data.now, mailKey: "", getQueue: async () => ({
      leads: [{ status: "New" }], followUp: [{}], invoices: [{}, {}], jobs: [],
      drafts: [{ id: "old", approved_at: new Date(baseTime - 1).toISOString() },
        { id: "new", approved_at: new Date(baseTime + 1).toISOString() }]
    }),
    draftInvoice: async id => { drafts.push(id); return { duplicate: false }; }
  });
  await start().tick();
  assert.deepEqual((await start().readStatus()).briefing, { leads: 1, quotes: 1, overdue: 2, jobs: 0, draftCandidates: 2 });
  assert.deepEqual(drafts, []);
  await start().changeAutoDraft(true);
  data.advance(quarter);
  await start().tick();
  assert.deepEqual(drafts, ["new"]);
  await start().changeAutoDraft(false);
  await start().tick();
  assert.deepEqual(drafts, ["new"]);
  const manifest = JSON.parse(fs.readFileSync("manifest-grin.webmanifest", "utf8"));
  assert.equal(manifest.start_url, "/admin/?view=grin");
  assert.equal(manifest.display, "standalone");
  assert.match(fs.readFileSync("netlify.toml", "utf8"), /\[functions\."grin-worker"\]\s+schedule = "\*\/15 \* \* \* \*"/);
});

test("owner request reaches the scheduled function and returns a stored receipt through the portal", async t => {
  const data = fixtures();
  t.mock.method(global, "fetch", async (endpoint, options = {}) => {
    if (endpoint === "https://api.resend.com/emails") {
      assert.equal(JSON.parse(options.body).subject, request.subject);
      return response({ id: "integration-receipt" });
    }
    const path = endpoint.replace("https://db.example/rest/v1/", "");
    if (!path.startsWith("green_grin_message_log")) return response([]);
    return response(await data.database(path, {
      method: options.method,
      body: options.body ? JSON.parse(options.body) : undefined,
      prefer: options.headers?.Prefer
    }));
  });
  t.mock.method(Date, "now", () => baseTime);
  process.env.SUPABASE_URL = "https://db.example";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-database-key";
  process.env.RESEND_API_KEY = "test-email-key";
  process.env.GREEN_GRIN_ADMIN_PIN = "test-pin";
  try {
    const { handler } = require("../netlify/functions/portal-grin");
    const { handler: scheduled } = require("../netlify/functions/grin-worker");
    const body = JSON.stringify({ action: "queue-inquiry", ...request });
    assert.equal((await handler({ httpMethod: "POST", headers: {}, body })).statusCode, 401);
    const headers = { "x-admin-pin": "test-pin" };
    assert.equal((await handler({ httpMethod: "POST", headers, body })).statusCode, 202);
    const run = await scheduled();
    assert.equal(run.statusCode, 200);
    assert.equal(JSON.parse(run.body).attempted, 1);
    const status = await handler({ httpMethod: "GET", headers, rawQuery: "section=automation" });
    const [job] = JSON.parse(status.body).jobs;
    assert.equal(job.status, "accepted");
    assert.equal(job.receipt, "integration-receipt");
  } finally {
    for (const key of ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RESEND_API_KEY", "GREEN_GRIN_ADMIN_PIN"]) delete process.env[key];
  }
});
