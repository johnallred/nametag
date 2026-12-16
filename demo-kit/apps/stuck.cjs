process.send?.({ type: "healthy" });
process.on("message", () => {});
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
