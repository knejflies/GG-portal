const crypto = require("node:crypto");
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ADMIN_PIN = process.env.GREEN_GRIN_ADMIN_PIN;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const INVOICE_FROM = (process.env.GREEN_GRIN_INVOICE_FROM || "Green Grin Lawns <ken@greengrinlawns.com>").replace("Green Grin Lawn & Landscape", "Green Grin Lawns");
const PORTAL_URL = process.env.GREEN_GRIN_PORTAL_URL || "https://portal.greengrinlawns.com/portal/";
const PUBLIC_SITE_URL = (process.env.URL || process.env.DEPLOY_PRIME_URL || "https://portal.greengrinlawns.com").replace(/\/$/, "");
const VENMO_HANDLE = String(process.env.GREEN_GRIN_VENMO_HANDLE || "@greengrinlawns").replace(/^@/, "");
const EMAIL_LOGO_URL = process.env.GREEN_GRIN_EMAIL_LOGO_URL || "https://portal.greengrinlawns.com/assets/green-grin-logo.png";
const { sendPushToTarget } = require("./push-helper");
const { requireAccounting } = require("./accounting-auth");
const { requireAdmin: requireOwner } = require("./portal-auth");

const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-admin-pin, x-employee-pin",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS"
};

function json(statusCode, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function requireSetup() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return "Supabase is not configured yet.";
  return null;
}

function requireAdmin(event) {
  return requireOwner(event, "Wrong admin PIN.");
}

async function supabase(path, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || "Supabase request failed.");
  return data;
}

function normalizeLineItems(value) {
  const rows = Array.isArray(value) ? value : [];
  return rows.slice(0, 100).map((item) => {
    const quantity = Math.max(0, Number(item?.quantity) || 0);
    const rate = Math.max(0, Number(item?.rate) || 0);
    const serviceDate = String(item?.service_date || item?.date || "").slice(0, 10);
    return {
      description: String(item?.description || "Service").trim().slice(0, 180),
      category: String(item?.category || "Service").trim().slice(0, 40),
      quantity,
      unit: String(item?.unit || "each").trim().slice(0, 24),
      rate,
      amount: Math.round(quantity * rate * 100) / 100,
      service_date: /^\d{4}-\d{2}-\d{2}$/.test(serviceDate) && displayInvoiceDate(serviceDate) ? serviceDate : ""
    };
  }).filter((item) => item.description && item.quantity > 0);
}

function invoicePayload(body) {
  const lineItems = normalizeLineItems(body.line_items);
  const subtotal = lineItems.length
    ? lineItems.reduce((sum, item) => sum + item.amount, 0)
    : Math.max(0, Number(body.subtotal ?? body.amount) || 0);
  const discount = Math.max(0, Number(body.discount) || 0);
  const taxRate = Math.max(0, Number(body.tax_rate) || 0);
  const taxable = Math.max(0, subtotal - discount);
  const taxAmount = Math.round(taxable * taxRate) / 100;
  const amount = Math.max(0, Math.round((taxable + taxAmount) * 100) / 100);
  const status = body.status || "Draft";
  const isPaid = status === "Paid";
  return {
    customer_user_id: body.customer_user_id || null,
    property_id: body.property_id || null,
    customer_code: body.customer_code || "",
    customer_name: body.customer_name || "Customer",
    phone: body.phone || "",
    email: body.email || "",
    additional_emails: [...new Set((Array.isArray(body.additional_emails) ? body.additional_emails : String(body.additional_emails || "").split(/[,;\s]+/)).map((value) => String(value || "").trim().toLowerCase()).filter((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)))].slice(0, 4),
    amount,
    subtotal,
    discount,
    tax_rate: taxRate,
    tax_amount: taxAmount,
    line_items: lineItems,
    due_date: body.due_date || null,
    status,
    sent_at: status === "Sent" ? (body.sent_at || new Date().toISOString()) : (body.sent_at || null),
    service_line: body.service_line || "",
    service_address: String(body.service_address || "").trim().slice(0, 300),
    project_scope: String(body.project_scope || "").trim().slice(0, 8000),
    notes: body.notes || "",
    payment_url: body.payment_url || "",
    payment_method: body.payment_method || "",
    payment_reference: body.payment_reference || "",
    payment_reported_at: body.payment_reported_at || null,
    billing_cycle: body.billing_cycle || null,
    idempotency_key: body.idempotency_key || null,
    source_entry_ids: Array.isArray(body.source_entry_ids) ? body.source_entry_ids : [],
    payment_confirmed_at: isPaid
      ? (body.payment_confirmed_at || new Date().toISOString())
      : null,
    source_estimate_id: body.source_estimate_id || null,
    source_estimate_number: String(body.source_estimate_number || "").trim().slice(0, 80),
    active: body.active !== false
  };
}

function legacyInvoicePayload(payload) {
  const legacy = { ...payload };
  delete legacy.payment_method;
  delete legacy.property_id;
  delete legacy.sent_at;
  delete legacy.payment_reference;
  delete legacy.payment_reported_at;
  delete legacy.payment_confirmed_at;
  delete legacy.subtotal;
  delete legacy.discount;
  delete legacy.tax_rate;
  delete legacy.tax_amount;
  delete legacy.line_items;
  delete legacy.service_address;
  delete legacy.project_scope;
  delete legacy.source_estimate_id;
  delete legacy.source_estimate_number;
  return legacy;
}

function firstInvoiceRow(rows) {
  if (Array.isArray(rows)) return rows[0] || null;
  return rows && typeof rows === "object" ? rows : null;
}

function isMissingPaymentColumn(error) {
  return /payment_method|payment_reference|payment_reported_at|payment_confirmed_at|subtotal|discount|tax_rate|tax_amount|line_items|service_address|project_scope|source_estimate_id|source_estimate_number|schema cache/i.test(error?.message || "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function displayInvoiceDate(value) {
  if (!value) return "";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const parsed = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (dateOnly && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) !== value) return "";
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toLocaleDateString("en-US", {
    timeZone: dateOnly ? "UTC" : "America/Boise",
    month: "long", day: "numeric", year: "numeric"
  });
}

function invoiceDate(invoice) {
  return displayInvoiceDate(invoice.invoice_date || invoice.sent_at || invoice.created_at) || "Not recorded";
}

function invoiceServiceDates(invoice) {
  return [...new Set(normalizeLineItems(invoice?.line_items).map((item) => item.service_date).filter(Boolean))]
    .sort().map(displayInvoiceDate).filter(Boolean);
}

async function addGuestPaymentLink(invoice) {
  if (!invoice?.id || invoice.status !== "Sent") return invoice;
  const token = crypto.randomBytes(32).toString("base64url");
  const updated = await supabase(`green_grin_invoices?id=eq.${encodeURIComponent(invoice.id)}`, { method: "PATCH", body: JSON.stringify({ guest_payment_token_hash: crypto.createHash("sha256").update(token).digest("hex"), guest_payment_token_expires_at: new Date(Date.now() + 90 * 86400000).toISOString() }) }).catch(() => []);
  return { ...(updated?.[0] || invoice), guest_payment_url: `${PUBLIC_SITE_URL}/guest-payment.html?token=${encodeURIComponent(token)}` };
}

function invoicePdfAttachment(invoice, receipt = false) {
  const displayText = (value) => String(value ?? "")
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7E\r\n\t]/g, "?");
  // Conservative Helvetica widths keep long addresses, notes, and rows inside their columns.
  const width = (value, size) => [...value].reduce((sum, char) => {
    if ("MW@%mw".includes(char)) return sum + 1;
    if (" ilI.,:;'!|".includes(char)) return sum + 0.37;
    return sum + (/[A-Z]/.test(char) ? 0.84 : 0.67);
  }, 0) * size;
  function wrap(value, maxWidth, size) {
    return displayText(value).split(/\r\n?|\n/).flatMap((paragraph) => {
      const lines = [];
      let line = "";
      for (const word of paragraph.trim().split(/[ \t]+/)) {
        const combined = line ? line + " " + word : word;
        if (width(combined, size) <= maxWidth) {
          line = combined;
          continue;
        }
        if (line) lines.push(line);
        line = "";
        for (const char of word) {
          if (width(line + char, size) > maxWidth) {
            lines.push(line);
            line = "";
          }
          line += char;
        }
      }
      return [...lines, line];
    });
  }

  const pages = [];
  let commands;
  let y;
  const green = "0.03 0.21 0.11";
  const muted = "0.32 0.40 0.35";
  const text = (x, baseline, size, value, color = "0.06 0.15 0.10", font = "F1") => {
    const escaped = displayText(value).replace(/[\\()]/g, "\\$&");
    commands.push(`${color} rg BT /${font} ${size} Tf ${x} ${baseline} Td (${escaped}) Tj ET`);
  };
  const bold = (x, baseline, size, value) => text(x, baseline, size, value, green, "F2");
  const rect = (x, bottom, w, h, color) => commands.push(`${color} rg ${x} ${bottom} ${w} ${h} re f`);
  const money = (value) => `$${Number(value || 0).toFixed(2)}`;
  const id = String(invoice.id || "").replace(/-/g, "");
  const documentNumber = invoice.invoice_number || (id ? `INV-${id.slice(0, 8).toUpperCase()}` : "INV-DRAFT");

  function startPage() {
    commands = [];
    pages.push(commands);
    rect(0, 0, 612, 792, "0.93 0.96 0.92");
    rect(36, 28, 540, 736, "1 1 1");
    rect(36, 702, 540, 3, "0.47 0.78 0.33");
    bold(233, 733, 23, "GREEN GRIN");
    bold(253, 715, 10, "LAWN & LANDSCAPE");
    text(56, 48, 9, "Green Grin Lawn & Landscape  |  208-614-2515  |  ken@greengrinlawns.com", muted);
    if (pages.length > 1) text(56, 679, 10, `${documentNumber} - continued`, muted);
    y = pages.length === 1 ? 680 : 656;
  }
  function reserve(height) {
    if (y - height >= 76) return false;
    startPage();
    return true;
  }
  function section(label, value) {
    if (!String(value ?? "").trim()) return;
    const lines = wrap(value, 500, 10);
    reserve(39);
    bold(56, y - 12, 13, label);
    y -= 24;
    for (const line of lines) {
      if (reserve(15)) {
        bold(56, y - 12, 13, `${label} (continued)`);
        y -= 24;
      }
      text(56, y - 10, 10, line);
      y -= 15;
    }
    y -= 15;
  }

  startPage();
  for (const line of wrap(`Hi ${invoice.customer_name || "there"},`, 500, 10)) {
    reserve(15);
    text(56, y - 10, 10, line);
    y -= 15;
  }
  reserve(45);
  bold(56, y - 24, 18, receipt ? "Payment received" : "Your invoice is ready");
  y -= 42;

  const items = normalizeLineItems(invoice.line_items);
  const project = Boolean(invoice.source_estimate_id || invoice.source_estimate_number);
  const dates = invoiceServiceDates(invoice);
  const summaryFields = [
    ["Invoice", documentNumber],
    ["Invoice date", invoiceDate(invoice)],
    ["Service", invoice.service_line || "Lawn and landscape service"],
    ["Project address", invoice.service_address],
    ["Service date(s)", dates.length > 3 ? "See line items below" : dates.join("; ") || "Not specified"],
    ["Amount", money(invoice.amount)],
    receipt ? ["Status", "Paid"] : ["Due", displayInvoiceDate(invoice.due_date) || "Upon receipt"],
    ...(receipt && invoice.payment_confirmed_at ? [["Payment date", displayInvoiceDate(invoice.payment_confirmed_at)]] : [])
  ];
  for (const [label, value] of summaryFields) {
    if (!value) continue;
    const lines = wrap(value, 360, 10);
    const height = lines.length * 14 + 3;
    reserve(height);
    rect(56, y - height, 500, height, "0.95 0.98 0.94");
    rect(56, y - height, 3, height, "0.47 0.78 0.33");
    bold(69, y - 13, 10, `${label}:`);
    lines.forEach((line, i) => text(170, y - 13 - i * 14, 10, line));
    y -= height;
  }
  y -= 14;
  section("Project scope", invoice.project_scope);

  function tableHeading() {
    rect(56, y - 23, 500, 23, "0.92 0.96 0.90");
    bold(68, y - 15, 9, "Description");
    if (!project) {
      bold(333, y - 15, 9, "Quantity");
      bold(429, y - 15, 9, "Rate");
    }
    bold(494, y - 15, 9, "Amount");
    y -= 23;
  }
  const rows = items.map((item) => {
    const lines = wrap(item.description, project ? 400 : 250, 9);
    const quantity = wrap(`${item.quantity} ${item.unit}`, 75, 9);
    const date = displayInvoiceDate(item.service_date);
    const height = Math.max(lines.length + Number(Boolean(date)), project ? 1 : quantity.length) * 13 + 6;
    return { item, lines, quantity, date, height };
  });
  if (rows.length) {
    reserve(23 + rows[0].height);
    tableHeading();
  }
  for (const { item, lines, quantity, date, height } of rows) {
    if (reserve(height)) tableHeading();
    lines.forEach((line, i) => text(68, y - 15 - i * 13, 9, line));
    if (date) text(68, y - 15 - lines.length * 13, 9, date, muted);
    if (!project) {
      quantity.forEach((line, i) => text(333, y - 15 - i * 13, 9, line));
      text(429, y - 15, 9, money(item.rate));
    }
    bold(494, y - 15, 9, money(item.amount));
    y -= height;
    rect(56, y, 500, 0.6, "0.82 0.88 0.82");
  }
  const totals = [
    ...(invoice.discount || invoice.tax_amount ? [["Subtotal", invoice.subtotal]] : []),
    ...(Number(invoice.discount) > 0 ? [["Discount", -Number(invoice.discount)]] : []),
    ...(Number(invoice.tax_amount) > 0 ? [["Tax", invoice.tax_amount]] : []),
    ["Total", invoice.amount]
  ];
  reserve(9 + totals.length * 20);
  y -= 9;
  for (const [label, amount] of totals) {
    rect(340, y - 20, 216, 20, "0.92 0.96 0.90");
    bold(352, y - 14, 10, label);
    const value = amount < 0 ? "-" + money(-amount) : money(amount);
    bold(542 - width(value, 10), y - 14, 10, value);
    y -= 20;
  }
  y -= 13;
  if (invoice.accepted_at) {
    section("Project approval", `Approved by ${invoice.accepted_by || "Customer"} on ${displayInvoiceDate(invoice.accepted_at)}`);
  }
  section("Notes", invoice.notes);
  const paymentHeight = receipt ? 40 : 51;
  reserve(paymentHeight);
  rect(56, y - paymentHeight, 500, paymentHeight, "0.95 0.98 0.94");
  bold(69, y - 15, 10, receipt ? "Payment received" : "Payment options");
  text(69, y - 29, 9, receipt ? "This receipt confirms your payment was recorded." : "Pay securely using the card link in your invoice email.", muted);
  if (!receipt) text(69, y - 42, 9, `Venmo: @${VENMO_HANDLE}  |  Checks payable to Green Grin Lawns.`, muted);

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>"
  ];
  const pageIds = pages.map((page, index) => {
    const pageId = objects.length + 1;
    const content = [...page, `0.32 0.40 0.35 rg BT /F1 9 Tf 500 48 Td (${index + 1} / ${pages.length}) Tj ET`].join("\n");
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content, "ascii")} >>\nstream\n${content}\nendstream`);
    return `${pageId} 0 R`;
  });
  objects[1] = `<< /Type /Pages /Kids [${pageIds.join(" ")}] /Count ${pages.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n ";
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("\n")}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return { filename: `${receipt ? "receipt" : "invoice"}-${invoice.id || "green-grin"}.pdf`, content: Buffer.from(pdf, "ascii").toString("base64") };
}

function invoiceEmailPayload(invoice, options = {}) {
  const receipt = options.receipt === true;
  const amount = `$${Number(invoice.amount || 0).toFixed(2)}`;
  const service = invoice.service_line || invoice.notes || "Lawn and landscape service";
  const due = displayInvoiceDate(invoice.due_date) || "Upon receipt";
  const customer = invoice.customer_name || "Customer";
  const address = String(invoice.service_address || "").trim();
  const scope = String(invoice.project_scope || "").trim();
  const items = normalizeLineItems(invoice.line_items);
  const invoiceDateText = invoiceDate(invoice);
  const paymentDateText = receipt ? displayInvoiceDate(invoice.payment_confirmed_at) : "";
  const serviceDates = invoiceServiceDates(invoice);
  const serviceDatesText = serviceDates.length ? serviceDates.join(", ") : "Not specified";
  const isProjectInvoice = Boolean(invoice.source_estimate_id || invoice.source_estimate_number);
  const itemText = items.map((item) => isProjectInvoice
    ? `${item.service_date ? `${displayInvoiceDate(item.service_date)} - ` : ""}${item.description}: $${item.amount.toFixed(2)}`
    : `${item.service_date ? `${displayInvoiceDate(item.service_date)} - ` : ""}${item.description}: ${item.quantity} ${item.unit} x $${item.rate.toFixed(2)} = $${item.amount.toFixed(2)}`);
  const itemRows = items.map((item) => {
    const itemDate = item.service_date ? `<br><span style="color:#526458;font-size:13px">${escapeHtml(displayInvoiceDate(item.service_date))}</span>` : "";
    const description = `<td style="padding:9px;border-bottom:1px solid #dce7d9">${escapeHtml(item.description)}${itemDate}</td>`;
    const amountCell = `<td style="padding:9px;border-bottom:1px solid #dce7d9;text-align:right;font-weight:bold">$${item.amount.toFixed(2)}</td>`;
    if (isProjectInvoice) return `<tr>${description}${amountCell}</tr>`;
    return `<tr>${description}<td style="padding:9px;border-bottom:1px solid #dce7d9;text-align:right">${escapeHtml(`${item.quantity} ${item.unit}`)}</td><td style="padding:9px;border-bottom:1px solid #dce7d9;text-align:right">$${item.rate.toFixed(2)}</td>${amountCell}</tr>`;
  }).join("");
  const itemHead = isProjectInvoice
    ? `<tr style="background:#edf6e9"><th style="padding:9px;text-align:left">Description</th><th style="padding:9px;text-align:right">Amount</th></tr>`
    : `<tr style="background:#edf6e9"><th style="padding:9px;text-align:left">Description</th><th style="padding:9px;text-align:right">Quantity</th><th style="padding:9px;text-align:right">Rate</th><th style="padding:9px;text-align:right">Amount</th></tr>`;
  const subject = receipt ? `Green Grin payment receipt - ${amount}` : `Green Grin invoice - ${amount}`;
  const venmoUrl = `https://venmo.com/u/${encodeURIComponent(VENMO_HANDLE)}`;
  const recipients = [...new Set([invoice.email, ...(Array.isArray(invoice.additional_emails) ? invoice.additional_emails : [])].map((value) => String(value || "").trim().toLowerCase()).filter((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)))];
  const guestPaymentUrl = invoice.guest_payment_url || `${PUBLIC_SITE_URL}/portal/`;
  const text = [
    `Hi ${customer},`,
    "",
    receipt ? "Thank you. Your Green Grin payment has been received." : "Your Green Grin invoice is ready.",
    `Service: ${service}`,
    address ? `Project address: ${address}` : "",
    `Invoice date: ${invoiceDateText}`,
    `Service date(s): ${serviceDatesText}`,
    paymentDateText ? `Payment date: ${paymentDateText}` : "",
    `Amount: ${amount}`,
    receipt ? "Status: Paid" : `Due: ${due}`,
    ...itemText,
    scope ? `Project scope:\n${scope}` : "",
    invoice.notes ? `Notes: ${invoice.notes}` : "",
    "",
    receipt ? `View your account: ${PORTAL_URL}` : `View your invoice: ${guestPaymentUrl}`,
    receipt ? "" : `Pay securely by card: ${guestPaymentUrl}`,
    receipt ? "" : "Checks payable to Green Grin Lawns.",
    "",
    "Green Grin Lawns"
  ].filter(Boolean).join("\n");
  return {
    from: INVOICE_FROM,
    to: recipients,
    subject,
    text,
    html: `<!doctype html><html><body style="margin:0;background:#eef4ec;color:#102419;font-family:Arial,sans-serif"><div style="max-width:680px;margin:0 auto;padding:28px 16px"><div style="background:#fff;padding:20px;border-radius:8px 8px 0 0;text-align:center"><img src="${escapeHtml(EMAIL_LOGO_URL)}" alt="Green Grin Lawn &amp; Landscape" width="420" style="display:block;width:100%;max-width:420px;height:auto;margin:0 auto" /></div><div style="background:#fff;padding:28px;border:1px solid #d5e2d2;border-top:4px solid #78c653;border-radius:0 0 8px 8px"><p style="margin-top:0">Hi ${escapeHtml(customer)},</p><h1 style="font-size:25px;color:#07351d">${receipt ? "Payment received" : "Your invoice is ready"}</h1><div style="background:#f2f8ef;border-left:4px solid #78c653;padding:16px;margin:22px 0"><p style="margin:0 0 8px"><strong>Service:</strong> ${escapeHtml(service)}</p>${address ? `<p style="margin:0 0 8px"><strong>Project address:</strong> ${escapeHtml(address)}</p>` : ""}<p style="margin:0 0 8px"><strong>Invoice date:</strong> ${escapeHtml(invoiceDateText)}</p><p style="margin:0 0 8px"><strong>Service date(s):</strong> ${escapeHtml(serviceDatesText)}</p>${paymentDateText ? `<p style="margin:0 0 8px"><strong>Payment date:</strong> ${escapeHtml(paymentDateText)}</p>` : ""}<p style="margin:0 0 8px"><strong>Amount:</strong> ${escapeHtml(amount)}</p><p style="margin:0"><strong>${receipt ? "Status" : "Due"}:</strong> ${escapeHtml(receipt ? "Paid" : due)}</p></div>${scope ? `<div style="margin:22px 0"><h2 style="font-size:18px;color:#07351d">Project scope</h2><p style="white-space:pre-wrap;line-height:1.55">${escapeHtml(scope)}</p></div>` : ""}${items.length ? `<table style="width:100%;border-collapse:collapse;margin:20px 0"><thead>${itemHead}</thead><tbody>${itemRows}</tbody></table>` : ""}${invoice.notes ? `<p><strong>Notes:</strong> ${escapeHtml(invoice.notes)}</p>` : ""}${receipt ? `<p style="margin:26px 0;padding:14px;background:#edf6e9;border-radius:6px"><strong>Receipt:</strong> This email confirms that your payment was recorded by Green Grin Lawns.</p>` : `<p style="margin:26px 0"><a href="${escapeHtml(guestPaymentUrl)}" style="display:inline-block;background:#78c653;color:#092114;text-decoration:none;font-weight:bold;padding:13px 20px;border-radius:6px;margin-right:8px">Pay securely with card</a><a href="${escapeHtml(guestPaymentUrl)}" style="display:inline-block;background:#07351d;color:#fff;text-decoration:none;font-weight:bold;padding:13px 20px;border-radius:6px;margin-right:8px">Review invoice</a><a href="${escapeHtml(venmoUrl)}" style="display:inline-block;background:#008cff;color:#fff;text-decoration:none;font-weight:bold;padding:13px 20px;border-radius:6px">Pay with Venmo</a></p><p style="color:#526458;font-size:13px">Card payments use a secure Helcim checkout link. Confirm the Venmo profile is @${escapeHtml(VENMO_HANDLE)} and include the invoice number in the payment note. Checks payable to Green Grin Lawns.</p>`}<p style="color:#526458;font-size:14px">Green Grin Lawns</p></div></div></body></html>`,
    attachments: [invoicePdfAttachment(invoice, receipt)]
  };
}

async function sendInvoiceEmail(invoice) {
  if (!invoice || invoice.status !== "Sent") return null;
  if (!invoice.email && !(invoice.additional_emails || []).length) return { enabled: Boolean(RESEND_API_KEY), sent: false, skipped: true, reason: "Customer has no email address." };
  if (!RESEND_API_KEY) return { enabled: false, sent: false, skipped: true, reason: "Invoice email is not configured in Netlify." };
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "User-Agent": "Green-Grin-Portal/1.0"
      },
      body: JSON.stringify(invoiceEmailPayload(invoice))
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return { enabled: true, sent: false, error: data.message || "Email provider rejected the invoice." };
    return { enabled: true, sent: true, id: data.id || null };
  } catch (error) {
    return { enabled: true, sent: false, error: error.message || "Invoice email could not be sent." };
  }
}

async function sendPaymentReceiptEmail(invoice) {
  if (!invoice || invoice.status !== "Paid") return null;
  if (!invoice.email && !(invoice.additional_emails || []).length) return { enabled: Boolean(RESEND_API_KEY), sent: false, skipped: true, reason: "Customer has no email address." };
  if (!RESEND_API_KEY) return { enabled: false, sent: false, skipped: true, reason: "Receipt email is not configured in Netlify." };
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json", "User-Agent": "Green-Grin-Portal/1.0" },
      body: JSON.stringify(invoiceEmailPayload(invoice, { receipt: true }))
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return { enabled: true, sent: false, error: data.message || "Email provider rejected the receipt." };
    return { enabled: true, sent: true, id: data.id || null };
  } catch (error) {
    return { enabled: true, sent: false, error: error.message || "Receipt email could not be sent." };
  }
}

async function recordReceiptDelivery(invoice, email) {
  if (!invoice?.id || !email?.sent || invoice.receipt_sent_at) return invoice;
  const deliveredAt = new Date().toISOString();
  const rows = await supabase(`green_grin_invoices?id=eq.${encodeURIComponent(invoice.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ receipt_sent_at: deliveredAt, receipt_email_id: email.id || null })
  }).catch(() => []);
  return rows?.[0] || { ...invoice, receipt_sent_at: deliveredAt, receipt_email_id: email.id || null };
}

async function saveInvoice(path, method, body) {
  const payload = invoicePayload(body);
  try {
    return await supabase(path, { method, body: JSON.stringify(payload) });
  } catch (error) {
    if (!isMissingPaymentColumn(error)) throw error;
    if (payload.project_scope) {
      throw new Error("Project invoice fields are not installed yet. Run the newest portal-setup.sql in Supabase, then save again.");
    }
    return await supabase(path, { method, body: JSON.stringify(legacyInvoicePayload(payload)) });
  }
}

async function recordFertilizerApplications(invoice) {
  if (!invoice || String(invoice.status || "").toLowerCase() === "draft") return [];
  const lines = normalizeLineItems(invoice.line_items).filter((item) => /fertilizer|fertilization|fertiliser/i.test(`${item.category} ${item.description}`));
  if (!lines.length || !invoice.id) return [];
  const existing = await supabase("green_grin_expenses?select=id,notes&expense_type=eq.fertilizer_application&limit=1000").catch(() => []);
  const marker = `Invoice ID: ${invoice.id}`;
  const saved = [];
  for (const line of lines) {
    if ((existing || []).some((row) => String(row.notes || "").includes(marker) && String(row.notes || "").includes(`Product: ${line.description}`))) continue;
    const notes = [
      marker,
      `Applied amount: ${line.quantity} ${line.unit}`,
      `Product: ${line.description}`,
      invoice.customer_name ? `Customer: ${invoice.customer_name}` : ""
    ].filter(Boolean).join(" | ").slice(0, 800);
    const rows = await supabase("green_grin_expenses", {
      method: "POST",
      body: JSON.stringify({
        expense_type: "fertilizer_application",
        expense_date: invoice.due_date || new Date().toISOString().slice(0, 10),
        vendor: `Fertilizer - ${invoice.customer_name || "Customer"}`.slice(0, 120),
        category: "Materials",
        amount: 0,
        subtotal: null,
        tax: null,
        payment_method: "Application record",
        notes,
        receipt_filename: "",
        mileage_start: null,
        mileage_end: null,
        mileage_miles: null,
        mileage_rate: null,
        ai_confidence: null,
        ai_raw: null,
        active: true
      })
    });
    if (rows?.[0]) saved.push(rows[0]);
  }
  return saved;
}

async function notifyInvoice(invoice) {
  if (!invoice || invoice.status !== "Sent") return null;
  const customer = await sendPushToTarget(supabase, {
    customer_user_id: invoice.customer_user_id || null,
    customer_code: invoice.customer_code || "",
    email: invoice.email || ""
  }, {
    title: "New Green Grin invoice",
    body: `${invoice.service_line || invoice.notes || "Monthly service"} - $${Number(invoice.amount || 0).toFixed(2)}`,
    url: "/portal/",
    tag: `green-grin-invoice-${invoice.id}`
  });
  const owner = await sendPushToTarget(supabase, { owner_type: "admin" }, {
    title: "Invoice sent",
    body: `${invoice.customer_name || "Customer"} - $${Number(invoice.amount || 0).toFixed(2)}`,
    url: "/admin/",
    tag: `green-grin-owner-invoice-${invoice.id}`
  });
  return {
    customer,
    owner,
    sent: Number(customer?.sent || 0) + Number(owner?.sent || 0),
    failed: Number(customer?.failed || 0) + Number(owner?.failed || 0),
    total: Number(customer?.total || 0) + Number(owner?.total || 0),
    enabled: customer?.enabled !== false || owner?.enabled !== false
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return json(200, {});

  const setupError = requireSetup();
  if (setupError) return json(500, { error: setupError });

  try {
    await requireAccounting(event, supabase);
    if (event.httpMethod === "GET") {
      const invoices = await supabase("green_grin_invoices?select=*&active=eq.true&order=created_at.desc&limit=500");
      return json(200, { invoices });
    }

    const body = JSON.parse(event.body || "{}");

    if (event.httpMethod === "POST") {
      if (new URLSearchParams(event.rawQuery || "").get("preview") === "1" || event.queryStringParameters?.preview === "1") {
        const id = body.draft?.id || body.id;
        const saved = id ? firstInvoiceRow(await supabase(
          `green_grin_invoices?select=*&id=eq.${encodeURIComponent(id)}&active=eq.true&limit=1`
        )) : null;
        if (id && !saved) return json(404, { error: "Invoice was not found." });
        if (!saved && !body.draft) return json(400, { error: "An invoice or draft is required." });
        if (body.receipt && (body.draft || saved?.status !== "Paid")) {
          return json(409, { error: "A receipt is available once the invoice is marked paid." });
        }

        const invoice = body.draft ? {
          ...saved,
          created_at: saved?.created_at || new Date().toISOString(),
          ...invoicePayload({
            ...body.draft,
            status: "Draft",
            sent_at: saved?.sent_at,
            source_estimate_id: saved?.source_estimate_id,
            source_estimate_number: saved?.source_estimate_number
          })
        } : saved;
        const attachment = invoicePdfAttachment(invoice, body.receipt === true);
        return { ...json(200, { attachment }), headers: { ...headers, "Cache-Control": "private, no-store" } };
      }
      if (body.idempotency_key) {
        const existing = await supabase(`green_grin_invoices?select=*&idempotency_key=eq.${encodeURIComponent(String(body.idempotency_key))}&limit=1`).catch(() => []);
        if (existing?.[0]) return json(200, { invoice: existing[0], duplicate: true, email: { sent: false, skipped: true, duplicate: true, reason: "This invoice already exists." } });
      }
      const rows = await saveInvoice("green_grin_invoices", "POST", body);
      let invoice = firstInvoiceRow(rows);
      if (!invoice) return json(500, { error: "The invoice could not be saved. Supabase returned no invoice record." });
      const fertilizerRecords = await recordFertilizerApplications(invoice);
      const push = body.notify_customer === true ? await notifyInvoice(invoice) : null;
      const emailInvoice = body.notify_customer === true && invoice.status === "Sent" ? await addGuestPaymentLink(invoice) : invoice;
      const email = body.notify_customer === true ? (invoice.status === "Paid" ? await sendPaymentReceiptEmail(invoice) : await sendInvoiceEmail(emailInvoice)) : null;
      if (invoice.status === "Paid") invoice = await recordReceiptDelivery(invoice, email);
      return json(200, { invoice, fertilizer_records: fertilizerRecords, push, email });
    }

    if (event.httpMethod === "PATCH") {
      if (!body.id) return json(400, { error: "Invoice id is required." });
      const rows = await saveInvoice(`green_grin_invoices?id=eq.${encodeURIComponent(body.id)}`, "PATCH", body);
      let invoice = firstInvoiceRow(rows);
      if (!invoice) return json(404, { error: "The invoice was not found or could not be updated." });
      const fertilizerRecords = await recordFertilizerApplications(invoice);
      const push = body.notify_customer === true ? await notifyInvoice(invoice) : null;
      const emailInvoice = body.notify_customer === true && invoice.status === "Sent" ? await addGuestPaymentLink(invoice) : invoice;
      const email = body.notify_customer === true ? (invoice.status === "Paid" ? await sendPaymentReceiptEmail(invoice) : await sendInvoiceEmail(emailInvoice)) : null;
      if (invoice.status === "Paid") invoice = await recordReceiptDelivery(invoice, email);
      return json(200, { invoice, fertilizer_records: fertilizerRecords, push, email });
    }

    if (event.httpMethod === "DELETE") {
      if (!body.id) return json(400, { error: "Invoice id is required." });
      const rows = await supabase(`green_grin_invoices?id=eq.${encodeURIComponent(body.id)}`, { method: "PATCH", body: JSON.stringify({ active: false, status: "Void" }) });
      return json(200, { ok: true, voided: true, invoice: rows?.[0] || null });
    }

    return json(405, { error: "Method not allowed." });
  } catch (error) {
    return json(error.statusCode || 500, { error: error.message });
  }
};

exports._test = { invoicePayload, normalizeLineItems, legacyInvoicePayload, firstInvoiceRow, isMissingPaymentColumn, escapeHtml, invoiceEmailPayload, sendInvoiceEmail, sendPaymentReceiptEmail, recordReceiptDelivery };
exports.invoiceEmailPayload = invoiceEmailPayload;
