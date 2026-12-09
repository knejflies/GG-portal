const { createAutomation } = require("../../netlify/lib/grin-automation");

exports.handler = async () => {
  if (!process.env.RESEND_API_KEY) {
    console.log("Grin preview: existing email credentials are unavailable for this deploy context.");
    return { statusCode: 503, body: '{"error":"Preview email service unavailable"}' };
  }
  const record = {
    id: "404ec99d-b716-4ede-83c8-5dd8af9f8205",
    template: "grin-inquiry-queued",
    created_at: new Date().toISOString(),
    phone: "ken@greengrinlawns.com",
    actor_name: "Grin",
    message: JSON.stringify({
      subject: "Grin test email",
      message: "This is the one test email you requested from Grin’s background email worker. It is only a delivery check. No action is needed.",
      next: 0,
      attempt: 0
    })
  };
  async function testStorage(query, options = {}) {
    if (options.method === "POST") return [options.body];
    if (options.method === "PATCH") {
      if (!query.includes(record.id)) return [];
      const expected = new URLSearchParams(query.split("?")[1]).get("actor_name");
      if (expected && expected !== "eq." + record.actor_name) return [];
      Object.assign(record, options.body);
      return [record];
    }
    return query.includes("template=in.") ? [record] : [];
  }
  try {
    await createAutomation(testStorage).tick();
    const accepted = record.template === "grin-inquiry-accepted" && Boolean(record.twilio_sid);
    const summary = { accepted, status: record.template, receipt: record.twilio_sid || null };
    console.log("Grin preview email result " + JSON.stringify(summary));
    return { statusCode: accepted ? 200 : 502, body: JSON.stringify(summary) };
  } catch {
    return { statusCode: 502, body: '{"error":"Grin could not verify email acceptance."}' };
  }
};
