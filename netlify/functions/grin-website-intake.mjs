import portalGrin from "./portal-grin.js";

export const config = {
  path: "/api/grin/website-inquiry",
  rateLimit: { windowLimit: 16, windowSize: 60, aggregateBy: ["ip", "domain"] }
};

export default async function intake(request) {
  const type = request.headers.get("content-type") || "";
  const reader = request.method === "POST" && type.toLowerCase().startsWith("application/json")
    ? request.body?.getReader() : null;
  let body;
  if (reader) {
    const decoder = new TextDecoder();
    let length = 0;
    body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 16000) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  }
  const result = await portalGrin.websiteIntake({
    headers: Object.fromEntries(request.headers), httpMethod: request.method, body
  });
  return new Response(result.statusCode === 204 ? null : result.body, {
    status: result.statusCode, headers: result.headers
  });
}
