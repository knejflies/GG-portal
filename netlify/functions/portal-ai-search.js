const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-6.2-astra";
const { requireAccounting } = require("./accounting-auth");

const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization, x-admin-pin", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

async function supabase(path) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json" } });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || "Could not load accounting records.");
  return data || [];
}

function aggregateRecords(invoices, expenses) {
  const paid = invoices.filter((row) => String(row.status || "").toLowerCase() === "paid");
  const grouped = (rows, key, amountKey = "amount") => rows.reduce((out, row) => { const label = String(row[key] || "Other").slice(0, 80); out[label] = (out[label] || 0) + Number(row[amountKey] || 0); return out; }, {});
  const byMonth = (rows) => rows.reduce((out, row) => { const date = String(row.payment_confirmed_at || row.expense_date || row.updated_at || row.created_at || "").slice(0, 7); if (date) out[date] = (out[date] || 0) + Number(row.amount || 0); return out; }, {});
  return { invoice_count: invoices.length, paid_invoice_count: paid.length, open_invoice_count: invoices.filter((row) => !["paid", "draft", "void"].includes(String(row.status || "").toLowerCase())).length, draft_invoice_count: invoices.filter((row) => String(row.status || "").toLowerCase() === "draft").length, paid_revenue_total: paid.reduce((sum, row) => sum + Number(row.amount || 0), 0), invoice_cost_total: invoices.reduce((sum, row) => sum + Number(row.internal_cost || row.material_cost || row.cost || 0), 0), expense_total: expenses.reduce((sum, row) => sum + Number(row.amount || 0), 0), revenue_by_service: grouped(paid, "service_line"), expenses_by_category: grouped(expenses, "category"), revenue_by_month: byMonth(paid), expenses_by_month: byMonth(expenses), note: "Data is aggregated and anonymized. Customer names, vendors, addresses, emails, IDs, and individual transactions are intentionally excluded." };
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return json(200, {});
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed." });
  if (!OPENAI_API_KEY) return json(503, { error: "AI search is not connected yet. Add OPENAI_API_KEY to Netlify environment variables." });
  try {
    await requireAccounting(event, async () => []);
    const body = JSON.parse(event.body || "{}");
    const question = String(body.question || "").trim().slice(0, 1000);
    if (!question) return json(400, { error: "Ask a question about your records." });
    const invoices = await supabase("green_grin_invoices?select=customer_name,payment_confirmed_at,updated_at,created_at,status,service_line,amount,internal_cost,material_cost,cost&active=eq.true&limit=5000");
    const expenses = await supabase("green_grin_expenses?select=expense_date,created_at,vendor,category,amount&active=eq.true&limit=5000").catch(() => []);
    const prompt = `You are the private accounting assistant for Green Grin Lawn & Landscape. Answer the owner's question using only the anonymized aggregate data below. Think through totals, dates, statuses, rankings, and comparisons. You cannot identify individual customers or transactions because those details were deliberately excluded. If the question asks for a specific customer, explain that the anonymized mode cannot answer it. If a true profit calculation is impossible because costs are incomplete, say so clearly and report the available revenue and expense totals instead. Never invent records. Keep the answer concise, show the key math, and mention the period used.\n\nQUESTION:\n${question}\n\nANONYMIZED AGGREGATES:\n${JSON.stringify(aggregateRecords(invoices, expenses))}`;
    const response = await fetch("https://api.openai.com/v1/responses", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` }, body: JSON.stringify({ model: OPENAI_MODEL, input: [{ role: "developer", content: "You are a careful business accounting analyst. Do not fabricate or expose secrets." }, { role: "user", content: prompt }], max_output_tokens: 700 }) });
    const data = await response.json().catch(() => null);
    if (!response.ok) return json(response.status === 401 ? 502 : 502, { error: data?.error?.message || "The AI service could not answer right now." });
    const answer = data?.output_text || (data?.output || []).flatMap((item) => item.content || []).map((part) => part.text || "").join(" ").trim();
    return json(200, { answer: answer || "The AI returned no answer." });
  } catch (error) {
    return json(error.statusCode || 500, { error: error.message || "AI search failed." });
  }
};
