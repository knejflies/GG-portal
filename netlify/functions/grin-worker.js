const { runGrinWorker } = require("./portal-grin");

exports.handler = async () => {
  try {
    const summary = await runGrinWorker();
    return { statusCode: 200, body: JSON.stringify(summary) };
  } catch (error) {
    console.error("Grin background worker:", error.message);
    return { statusCode: 503, body: '{"error":"Grin could not complete the background check."}' };
  }
};
