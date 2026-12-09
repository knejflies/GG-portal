if (process.env.CONTEXT !== "deploy-preview") {
  throw new Error("The Grin mail check can only build as a pull request preview.");
}
