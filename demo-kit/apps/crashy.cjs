process.send?.({ type: "healthy" });
setInterval(() => {}, 1000);
setTimeout(() => process.exit(1), 6000);
