import express from "express";
import newLaunchesHandler from "./api/new-launches.js";
import tokenLifecycleHandler from "./api/token-lifecycle.js";
import setupHeliusWebhookHandler from "./api/setup-helius-webhook.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

// Keep the existing Vercel-style API handlers working behind Express.
app.all("/api/new-launches", (req, res) => newLaunchesHandler(req, res));
app.all("/api/token-lifecycle", (req, res) => tokenLifecycleHandler(req, res));
app.all("/api/setup-helius-webhook", (req, res) => setupHeliusWebhookHandler(req, res));

app.get("/healthz", (_req, res) => res.status(200).json({ ok: true, service: "kexium" }));

// Serve the existing HTML application without changing its UI or trading code.
app.use(express.static(process.cwd(), { extensions: ["html"] }));

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`KEXIUM server listening on port ${port}`);
});
