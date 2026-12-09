const { createHash } = require("node:crypto");
const { header, isAdminRequest } = require("./portal-auth");
const { createAutomation } = require("../lib/grin-automation");
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
const isId = value => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(String(value || ""));
const origins = new Set(["https://greengrinlawns.com", "https://www.greengrinlawns.com"]);
const assistantOrigin = process.env.GRIN_APP_ORIGIN || "https://green-grin-assistant.netlify.app";
const source = "Grin website";
const limit = 100;
const clean = (value, size) => typeof value === "string" ? value.trim().slice(0, size) : "";
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Boise", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const cents = value => value === null || value === "" || value === undefined ? NaN : Math.round(Number(value) * 100);
function stableId(value) {
  const id = createHash("sha256").update(value).digest("hex");
  return id.slice(0, 8) + "-" + id.slice(8, 12) + "-4" + id.slice(13, 16) + "-8" + id.slice(17, 20) + "-" + id.slice(20, 32);
}
const response = (statusCode, data, cors = {}) => ({
  statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors },
  body: JSON.stringify(data)
});
function error(status, message) {
  return Object.assign(new Error(message), { status });
}
async function database(path, options = {}) {
  const result = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: options.method || "GET",
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(5000),
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": "application/json", Prefer: options.prefer || "return=representation" }
  });
  const data = await result.json().catch(() => null);
  if (!result.ok || !Array.isArray(data)) throw error(503, "Portal records are temporarily unavailable.");
  return data;
}
function readBody(event) {
  if (event.isBase64Encoded || typeof event.body !== "string" || Buffer.byteLength(event.body) > 16000) {
    throw error(400, "Use the website request form.");
  }
  try {
    const body = JSON.parse(event.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw error(400, "Use a valid request.");
  }
}
function websiteLead(body) {
  const name = clean(body.name, 120);
  const phone = clean(body.phone, 50).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  const email = clean(body.email, 254).toLowerCase();
  if (!name || !/^\d{10}$/.test(phone) || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw error(400, "A name and valid phone number are required.");
  }
  const city = clean(body.city, 90);
  const form = body.form === "landscaping" ? "Landscaping project page" : "Main contact form";
  const service = body.form === "landscaping" ? "Landscaping request" : clean(body.service, 120) || "Service request";
  const address = [clean(body.address, 240), city].filter(Boolean).join(", ");
  const notes = [clean(body.message, 2400), clean(body.projectTypes, 320), clean(body.size, 120), clean(body.timing, 120)]
    .filter(Boolean).join("\n");
  return {
    id: stableId(JSON.stringify([source, today(), phone, form, service, address, notes, email])),
    customer_name: name, phone, email, address, service_type: service, notes,
    status: "New", lead_source: source, lead_campaign: form
  };
}
const estimateSelect = "id,estimate_number,customer_name,project_title,status,updated_at,approved_at,invoice_id,deposit_invoice_id,deposit_amount,contract_template,total";
const invoiceQuery = "green_grin_invoices?select=id,customer_name,status,due_date,amount,source_estimate_id&active=eq.true";
const estimateQuery = "green_grin_estimates?select=" + estimateSelect;
const jobQuery = "green_grin_jobs?select=id,customer_name,service_type,status,scheduled_date,preferred_date,address,assigned_employee_name";
const leadQuery = "green_grin_jobs?select=id,created_at,customer_name,phone,email,address,service_type,notes,status,lead_campaign&lead_source=eq." + encodeURIComponent(source);
const activeDraftCandidate = (quote, linked) => Boolean(quote.approved_at && ["Approved", "Converted"].includes(quote.status) &&
  !quote.invoice_id && !quote.deposit_invoice_id && Number(quote.deposit_amount || 0) === 0 &&
  quote.contract_template === "landscaping" && cents(quote.total) > 0 && !linked.has(quote.id));
async function loadQueue() {
  const date = today();
  const end = new Date(date + "T00:00:00Z");
  end.setUTCDate(end.getUTCDate() + 7);
  const nextDate = end.toISOString().slice(0, 10);
  const prefix = invoiceQuery + "&status=not.in.(Draft,Paid,Void,Cancelled,Canceled)";
  const [leads, estimates, invoices, jobs] = await Promise.all([
    database(leadQuery + "&status=in.(New,Contacted)&order=created_at.desc&limit=" + limit),
    database(estimateQuery + "&status=in.(Quoted,Approved,Converted)&order=updated_at.desc&limit=" + limit),
    database(prefix + "&due_date=lt." + date + "&order=due_date.asc&limit=" + limit),
    database(jobQuery + "&scheduled_date=gte." + date + "T00:00:00Z&scheduled_date=lt." + nextDate +
      "T12:00:00Z&status=not.in.(Completed,Archived,Cancelled,Paid)&order=scheduled_date.asc&limit=" + limit)
  ]);
  const followUp = estimates.filter(quote => quote.status === "Quoted");
  const possible = estimates.filter(quote => activeDraftCandidate(quote, new Set()));
  const linked = possible.length
    ? await database("green_grin_invoices?select=source_estimate_id&source_estimate_id=in.(" + possible.map(quote => quote.id).filter(isId).join(",") + ")")
    : [];
  const alreadyInvoiced = new Set(linked.map(invoice => invoice.source_estimate_id));
  const zone = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Boise", year: "numeric", month: "2-digit", day: "2-digit" });
  return { leads, followUp, drafts: possible.filter(quote => !alreadyInvoiced.has(quote.id)),
    invoices, jobs: jobs.filter(job => {
      const scheduled = zone.format(new Date(job.scheduled_date));
      return scheduled >= date && scheduled < nextDate;
    }), limit };
}
async function createInvoiceDraft(id, expectedTotal) {
  const [estimate] = await database("green_grin_estimates?select=" + estimateSelect +
    ",customer_user_id,customer_code,phone,email,subtotal,discount,tax_amount,tax_rate,invoice_due_date,service_address,project_scope&id=eq." + id + "&limit=1");
  if (!estimate) throw error(404, "Quote not found.");
  const linked = await database("green_grin_invoices?select=id,status&source_estimate_id=eq." + id + "&limit=1");
  if (linked[0]) return { duplicate: true, invoice: linked[0] };
  if (!activeDraftCandidate(estimate, new Set())) throw error(409, "This quote is already billed or needs billing review.");
  const subtotal = cents(estimate.subtotal);
  const discount = cents(estimate.discount ?? 0);
  const tax = cents(estimate.tax_amount ?? 0);
  const taxRate = Number(estimate.tax_rate || 0);
  const total = cents(estimate.total);
  if (expectedTotal !== undefined && (!Number.isSafeInteger(expectedTotal) || expectedTotal !== total)) {
    throw error(409, "The quote amount changed. Ask Grin to show the eligible draft again.");
  }
  if (![subtotal, discount, tax, total].every(Number.isSafeInteger) || discount < 0 || tax < 0 ||
      !Number.isFinite(taxRate) || taxRate < 0 || subtotal - discount + tax !== total || subtotal - discount < 0) {
    throw error(409, "The signed quote amounts need to be reconciled before drafting an invoice.");
  }
  const description = clean(estimate.project_title, 150) || "Approved project";
  const key = "estimate:" + id + ":project";
  const inserted = await database("green_grin_invoices?on_conflict=id", {
    method: "POST", prefer: "resolution=ignore-duplicates,return=representation",
    body: {
      id: stableId(key),
      customer_user_id: estimate.customer_user_id || null, customer_code: estimate.customer_code || "",
      customer_name: estimate.customer_name, email: estimate.email || "", phone: estimate.phone || "",
      subtotal: subtotal / 100, discount: discount / 100, tax_amount: tax / 100, tax_rate: taxRate, amount: total / 100,
      line_items: [{ description, category: "Service", quantity: 1, unit: "project", rate: subtotal / 100, amount: subtotal / 100 }],
      status: "Draft", active: true, service_line: description, service_address: estimate.service_address || "",
      project_scope: estimate.project_scope || "", due_date: estimate.invoice_due_date || null,
      source_estimate_id: id, source_estimate_number: estimate.estimate_number, idempotency_key: key
    }
  }).catch(async failure => {
    const [existing] = await database("green_grin_invoices?select=id,status&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
    if (!existing) throw failure;
    return [];
  });
  if (inserted[0]?.id && inserted[0].status === "Draft") return { invoice: inserted[0], duplicate: false };
  const [existing] = await database("green_grin_invoices?select=id,status&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
  if (existing?.id) return { invoice: existing, duplicate: true };
  throw error(503, "The draft invoice could not be verified.");
}
exports.websiteIntake = async event => {
  const origin = header(event, "origin");
  const cors = origins.has(origin) ? {
    "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS", Vary: "Origin"
  } : {};
  try {
    if (!origins.has(origin)) throw error(403, "Website origin is not allowed.");
    if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw error(503, "Portal records are temporarily unavailable.");
    if (event.httpMethod !== "POST") return response(405, { error: "Method not allowed." }, cors);
    const lead = websiteLead(readBody(event));
    await database("green_grin_jobs?on_conflict=id", {
      method: "POST", body: lead, prefer: "resolution=ignore-duplicates,return=representation"
    });
    return response(202, { received: true }, cors);
  } catch (failure) {
    return response(failure.status || 500, { error: failure.status ? failure.message : "Grin could not complete the request." }, cors);
  }
};

exports.handler = async event => {
  const origin = header(event, "origin");
  const cors = origin === assistantOrigin ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  } : { Vary: "Origin" };
  if (event.httpMethod === "OPTIONS" && origin === assistantOrigin) {
    return { statusCode: 204, headers: cors, body: "" };
  }
  const send = (status, data) => response(status, data, cors);
  try {
    if (!isAdminRequest(event)) throw error(401, "Owner sign-in is required.");
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw error(503, "Portal records are temporarily unavailable.");
    if (event.httpMethod === "GET") {
      const section = new URLSearchParams(event.rawQuery || "").get("section");
      return send(200, section === "automation" ? await automation.readStatus() : await loadQueue());
    }
    if (event.httpMethod === "POST") {
      const body = readBody(event);
      if (body.action === "queue-inquiry") return send(202, await automation.addInquiry(body));
      if (body.action === "cancel-inquiry") return send(200, await automation.cancel(body.id));
      if (body.action === "set-auto-draft" && typeof body.enabled === "boolean") {
        return send(200, await automation.changeAutoDraft(body.enabled));
      }
      if (!isId(body.id)) throw error(400, "Select a valid record.");
      if (body.action === "draft-invoice") return send(200, await createInvoiceDraft(body.id, body.expectedTotal));
      if (body.action === "contacted") {
        const rows = await database(leadQuery + "&id=eq." + body.id + "&status=eq.New", { method: "PATCH", body: { status: "Contacted" } });
        if (!rows[0]?.id) throw error(409, "This lead no longer needs first contact.");
        return send(200, { contacted: true });
      }
    }
    return send(405, { error: "Method not allowed." });
  } catch (failure) {
    return send(failure.status || 500, { error: failure.status ? failure.message : "Grin could not complete the request." });
  }
};

const automation = createAutomation(database, { getQueue: loadQueue, draftInvoice: createInvoiceDraft });
exports.runGrinWorker = () => automation.tick();
