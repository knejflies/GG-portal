const { randomUUID, createHash } = require("node:crypto");

const taskPrefix = "grin-inquiry-";
const heartbeatId = "858294c6-ac99-4d12-a38c-439fcdf04da6";
const log = "green_grin_message_log";
const step = 15 * 60000;
const maxAge = 20 * 60 * 60000;
const maxTries = 4;
const select = "id,created_at,phone,template,message,actor_name,twilio_sid";
const isId = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const stamp = value => new Date(value).toISOString();
const text = (value, max) => typeof value === "string" && value.trim().length <= max ? value.trim() : "";

function validate(body) {
  const to = text(body.to, 254).toLowerCase();
  const subject = text(body.subject, 180);
  const message = text(body.message, 5000);
  const requestId = text(body.requestId, 36);
  if (!isId(requestId) || !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(to) || !subject || /[\r\n]/.test(subject) || !message) {
    throw Object.assign(new Error("Enter one company email address, a subject, and a message."), { status: 400 });
  }
  return { to, subject, message, requestId };
}

function unpack(row) {
  try { return { subject: "", message: "", next: 0, attempt: 0, ...JSON.parse(row.message) }; }
  catch { return { subject: "", message: "", next: 0, attempt: 0 }; }
}
const byId = id => log + "?id=eq." + id;
const taskType = row => row.template.startsWith(taskPrefix) ? row.template.slice(taskPrefix.length) : "";
const visible = row => {
  const { subject, message, next, attempt, issue } = unpack(row);
  return {
    id: row.id, to: row.phone, subject, message, next, attempt, issue,
    status: taskType(row), createdAt: row.created_at, receipt: row.twilio_sid
  };
};

function createAutomation(database, { mailKey = process.env.RESEND_API_KEY, sender = process.env.GREEN_GRIN_INVOICE_FROM ||
  "Green Grin Lawns <ken@greengrinlawns.com>", fetcher = fetch, now = Date.now, getQueue, draftInvoice } = {}) {
  async function readStatus() {
    const [jobs, heartbeat] = await Promise.all([
      database(log + "?select=" + select + "&template=like.grin-inquiry-*&order=created_at.desc&limit=30"),
      database(byId(heartbeatId) + "&select=" + select + "&limit=1")
    ]);
    const status = heartbeat[0] ? unpack(heartbeat[0]) : {};
    return { jobs: jobs.map(visible), emailReady: Boolean(mailKey), lastRun: status.lastRun,
      briefing: status.briefing, issue: status.issue, autoDraft: status.autoDraft === true };
  }

  async function addInquiry(body) {
    if (!mailKey) throw Object.assign(new Error("The portal’s existing email delivery is unavailable."), { status: 503 });
    const { requestId, to, subject, message } = validate(body);
    const id = createHash("sha256").update("grin-inquiry:" + requestId).digest("hex")
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
    const [previous] = await database(byId(id) + "&select=" + select + "&limit=1");
    if (previous) {
      const saved = unpack(previous);
      if (previous.phone !== to || saved.subject !== subject || saved.message !== message) {
        throw Object.assign(new Error("An earlier version of this inquiry is already in Grin’s queue."), { status: 409 });
      }
      return visible(previous);
    }
    const recent = await database(log + "?select=id&template=like.grin-inquiry-*&created_at=gte." + stamp(now() - 24 * 60 * 60000) + "&limit=10");
    if (recent.length >= 10) throw Object.assign(new Error("Grin reached its limit of ten company inquiries in 24 hours."), { status: 429 });
    const [saved] = await database(log + "?on_conflict=id", {
      method: "POST", prefer: "resolution=ignore-duplicates,return=representation",
      body: { id, phone: to, template: taskPrefix + "queued", message: JSON.stringify({ subject, message, next: now(), attempt: 0 }),
        actor_type: "Owner", actor_name: "Grin" }
    });
    const row = saved || (await database(byId(id) + "&select=" + select + "&limit=1"))[0];
    if (!row) throw new Error("The inquiry could not be saved for background delivery.");
    const values = unpack(row);
    if (row.phone !== to || values.subject !== subject || values.message !== message) {
      throw Object.assign(new Error("An earlier version of this inquiry is already in Grin’s queue."), { status: 409 });
    }
    return visible(row);
  }

  async function cancel(id) {
    if (!isId(id)) throw Object.assign(new Error("Select a queued inquiry."), { status: 400 });
    const [row] = await database(byId(id) + "&template=eq." + taskPrefix + "queued", {
      method: "PATCH", body: { template: taskPrefix + "cancelled" }
    });
    if (!row) throw Object.assign(new Error("This inquiry has already started or is no longer queued."), { status: 409 });
    return visible(row);
  }

  async function changeAutoDraft(enabled) {
    const [row] = await database(byId(heartbeatId) + "&select=" + select + "&limit=1");
    const state = row ? unpack(row) : {};
    const policy = { ...state, autoDraft: enabled === true,
      draftSince: enabled === true ? (state.autoDraft && state.draftSince) || stamp(now()) : null };
    const update = { message: JSON.stringify(policy), twilio_sid: "grin-policy-" + randomUUID() };
    if (row) await database(byId(heartbeatId), { method: "PATCH", body: update });
    else await database(log + "?on_conflict=id", { method: "POST", prefer: "resolution=merge-duplicates,return=representation",
      body: { id: heartbeatId, phone: "", template: "grin-worker-status", actor_type: "Owner", actor_name: "Grin", ...update } });
    return { autoDraft: policy.autoDraft };
  }

  async function send(row, data, started) {
    const lease = "Grin:" + randomUUID();
    const eligible = byId(row.id) + "&template=eq." + row.template + "&actor_name=eq." + encodeURIComponent(row.actor_name);
    const claim = { ...data, attempt: data.attempt + 1, leaseUntil: started + 2 * 60000, issue: "" };
    const [locked] = await database(eligible, {
      method: "PATCH", body: { template: taskPrefix + "processing", actor_name: lease, message: JSON.stringify(claim) }
    });
    if (!locked) return "unclaimed";
    const update = async (status, values, receipt) => database(byId(row.id) + "&actor_name=eq." + encodeURIComponent(lease), {
      method: "PATCH", body: { template: taskPrefix + status, actor_name: "Grin", message: JSON.stringify(values),
        ...(receipt ? { twilio_sid: receipt } : {}) }
    });
    if (started - Date.parse(row.created_at) >= maxAge || data.attempt >= maxTries) {
      await update("review", { ...claim, issue: "The retry window ended. Check the email provider before sending again." });
      return "review";
    }
    if (!mailKey) {
      await update("review", { ...claim, issue: "The portal’s email service is unavailable." });
      return "review";
    }
    let result, receipt;
    try {
      result = await fetcher("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { Authorization: "Bearer " + mailKey, "Content-Type": "application/json", "Idempotency-Key": "grin-inquiry/" + row.id },
        body: JSON.stringify({ from: sender, to: [row.phone], subject: data.subject, text: data.message })
      });
      if (result.ok) receipt = (await result.json().catch(() => ({}))).id;
    } catch {
      result = null;
    }
    if (typeof receipt === "string" && receipt) {
      await update("accepted", { ...claim, issue: "", acceptedAt: stamp(now()) }, receipt);
      return "accepted";
    }
    const recoverable = !result || result.ok || [408, 409, 429].includes(result.status) || result.status >= 500;
    const status = recoverable && claim.attempt < maxTries ? "queued" : "review";
    await update(status, { ...claim, next: started + step * claim.attempt,
      issue: result ? "Email provider response " + result.status + "." : "Email provider did not respond." });
    return status;
  }

  async function tick() {
    const started = now();
    const [rows, statusRows] = await Promise.all([
      database(log + "?select=" + select + "&template=in.(grin-inquiry-queued,grin-inquiry-processing)&order=created_at.asc&limit=40"),
      database(byId(heartbeatId) + "&select=" + select + "&limit=1")
    ]);
    const state = statusRows[0] ? unpack(statusRows[0]) : {};
    const due = rows.filter(row => {
      const values = unpack(row);
      return taskType(row) === "queued" ? values.next <= started : values.leaseUntil <= started;
    }).slice(0, 3);
    const outcomes = await Promise.allSettled(due.map(row => send(row, unpack(row), started)));
    let briefing = state.briefing, issue = outcomes.some(value => value.status === "rejected") ? "An inquiry status needs review." : "";
    let drafted = 0;
    if (getQueue) {
      try {
        const queue = await getQueue();
        briefing = { leads: queue.leads.filter(row => row.status === "New").length, quotes: queue.followUp.length,
          overdue: queue.invoices.length, jobs: queue.jobs.length, draftCandidates: queue.drafts.length };
        if (state.autoDraft && state.draftSince && draftInvoice && now() - started < 10000) {
          const candidates = queue.drafts.filter(row => Date.parse(row.approved_at) >= Date.parse(state.draftSince)).slice(0, 2);
          const attempts = await Promise.allSettled(candidates.map(row => draftInvoice(row.id)));
          drafted = attempts.filter(value => value.status === "fulfilled" && !value.value.duplicate).length;
          if (attempts.some(value => value.status === "rejected")) issue = "An eligible invoice draft needs billing review.";
        }
      } catch {
        issue = "Grin could not refresh the operations briefing.";
      }
    }
    const lastRun = stamp(started);
    const status = { ...state, lastRun, briefing, issue };
    const updated = { message: JSON.stringify(status), actor_name: "Grin" };
    if (statusRows[0]) {
      // A concurrent owner preference change should win; the next run then refreshes the status.
      const ownerRevision = statusRows[0].twilio_sid;
      await database(byId(heartbeatId) + (ownerRevision ? "&twilio_sid=eq." + encodeURIComponent(ownerRevision) :
        "&twilio_sid=is.null"), { method: "PATCH", body: updated });
    } else {
      await database(log + "?on_conflict=id", { method: "POST", prefer: "resolution=ignore-duplicates,return=representation",
        body: { id: heartbeatId, phone: "", template: "grin-worker-status", actor_type: "Owner", ...updated } });
    }
    return { lastRun, attempted: due.length, drafted, issue };
  }
  return { readStatus, addInquiry, cancel, changeAutoDraft, tick };
}
module.exports = { createAutomation };
