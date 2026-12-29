"use strict";

const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const multer = require("multer");
const extract = require("extract-zip");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const app = express();
const PORT = Number(process.env.PORT || 8080);
const ROOT = path.resolve(process.env.EDWIN_DATA_DIR || path.join(__dirname, "data"));
const SERVERS_DIR = path.join(ROOT, "servers");
const DB_FILE = path.join(ROOT, "servers.json");
const ADMIN_PASSWORD = process.env.EDWIN_ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.EDWIN_SESSION_SECRET || "";
const MAX_SERVERS = Math.max(1, Number(process.env.EDWIN_MAX_SERVERS || 20));
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.EDWIN_MAX_UPLOAD_MB || 100));
const MEMORY_LIMIT = process.env.EDWIN_CONTAINER_MEMORY || "512m";
const CPU_LIMIT = String(Math.max(0.1, Number(process.env.EDWIN_CONTAINER_CPUS || 1)));
const runtimes = {
  node: { image: "node:22-alpine", command: "node index.js" },
  python: { image: "python:3.12-alpine", command: "python main.py" },
  bun: { image: "oven/bun:1-alpine", command: "bun run index.ts" }
};

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  console.error("EDWIN_ADMIN_PASSWORD is required and must be at least 12 characters.");
  process.exit(1);
}
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error("EDWIN_SESSION_SECRET is required and must be at least 32 characters.");
  process.exit(1);
}

fs.mkdirSync(SERVERS_DIR, { recursive: true });
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieSession({
  name: "edwin_session",
  keys: [SESSION_SECRET],
  httpOnly: true,
  sameSite: "strict",
  secure: process.env.NODE_ENV === "production",
  maxAge: 7 * 24 * 60 * 60 * 1000
}));

const upload = multer({
  dest: path.join(ROOT, "uploads"),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 }
});
fs.mkdirSync(path.join(ROOT, "uploads"), { recursive: true });

function readDb() {
  try {
    const value = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function writeDb(rows) {
  const temp = DB_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(rows, null, 2), { mode: 0o600 });
  fs.renameSync(temp, DB_FILE);
}
function safeId(id) {
  return typeof id === "string" && /^[a-f0-9]{12}$/.test(id);
}
function getServer(id) {
  if (!safeId(id)) return null;
  return readDb().find(s => s.id === id) || null;
}
function serverDir(id) { return path.join(SERVERS_DIR, id); }
function dockerServerDir(id) { return path.join(process.env.EDWIN_HOST_SERVERS_DIR || SERVERS_DIR, id); }
function containerName(id) { return "edwin-" + id; }
async function docker(args, timeout = 120000) {
  return execFileAsync("docker", args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
}
async function containerExists(id) {
  try {
    await docker(["inspect", containerName(id)], 15000);
    return true;
  } catch { return false; }
}
async function containerRunning(id) {
  try {
    const { stdout } = await docker(["inspect", "-f", "{{.State.Running}}", containerName(id)], 15000);
    return stdout.trim() === "true";
  } catch { return false; }
}
async function snapshot(s) {
  const running = await containerRunning(s.id);
  let status = running ? "running" : "stopped";
  let logs = "";
  let stats = { memory: "—", cpu: "—" };
  try {
    const { stdout } = await docker(["inspect", "-f", "{{.State.Status}}", containerName(s.id)], 15000);
    status = stdout.trim() || status;
  } catch {}
  if (running) {
    try {
      const { stdout } = await docker(["stats", "--no-stream", "--format", "{{.MemUsage}}|{{.CPUPerc}}", containerName(s.id)], 15000);
      const parts = stdout.trim().split("|");
      stats = { memory: parts[0] || "—", cpu: parts[1] || "—" };
    } catch {}
  }
  return { ...s, status, running, stats };
}
function requireAuth(req, res, next) {
  if (req.session && req.session.edwin === true) return next();
  return res.status(401).json({ error: "تسجيل الدخول مطلوب" });
}
function sameOrigin(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== req.get("host")) return res.status(403).json({ error: "Origin not allowed" });
    } catch { return res.status(403).json({ error: "Invalid Origin" }); }
  }
  next();
}
app.use("/api", sameOrigin);

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "Edwin", version: "2.0.0" }));
app.post("/api/login", (req, res) => {
  const supplied = String(req.body?.password || "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "كلمة المرور غير صحيحة" });
  req.session = { edwin: true };
  res.json({ ok: true });
});
app.post("/api/logout", requireAuth, (req, res) => { req.session = null; res.json({ ok: true }); });

app.get("/api/servers", requireAuth, async (_req, res) => {
  try { res.json({ servers: await Promise.all(readDb().map(snapshot)) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/servers", requireAuth, async (req, res) => {
  const rows = readDb();
  if (rows.length >= MAX_SERVERS) return res.status(429).json({ error: "وصلت إلى الحد الأقصى للخوادم المحدد في إعدادات Edwin" });
  const name = String(req.body?.name || "").trim().slice(0, 48);
  const runtime = String(req.body?.runtime || "node");
  const command = String(req.body?.command || runtimes[runtime]?.command || "").trim().slice(0, 500);
  if (!name) return res.status(400).json({ error: "اكتب اسم الخادم" });
  if (!runtimes[runtime]) return res.status(400).json({ error: "لغة التشغيل غير مدعومة" });
  if (!command || /[\u0000-\u0008]/.test(command)) return res.status(400).json({ error: "أمر التشغيل غير صالح" });
  const id = crypto.randomBytes(6).toString("hex");
  const row = { id, name, runtime, image: runtimes[runtime].image, command, createdAt: new Date().toISOString() };
  fs.mkdirSync(serverDir(id), { recursive: true });
  rows.push(row);
  writeDb(rows);
  res.status(201).json({ server: await snapshot(row) });
});
app.post("/api/servers/:id/start", requireAuth, async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) return res.status(404).json({ error: "الخادم غير موجود" });
  try {
    if (await containerExists(s.id)) await docker(["start", containerName(s.id)]);
    else {
      await docker(["pull", s.image], 600000);
      await docker([
        "run", "-d", "--name", containerName(s.id), "--restart", "unless-stopped",
        "--label", "app.edwin.managed=true", "--memory", MEMORY_LIMIT, "--cpus", CPU_LIMIT,
        "--pids-limit", "256", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--init", "--network", "bridge",
        "-w", "/workspace", "-v", dockerServerDir(s.id) + ":/workspace:rw", s.image, "sh", "-lc", s.command
      ], 120000);
    }
    res.json({ ok: true, server: await snapshot(s) });
  } catch (e) { res.status(500).json({ error: String(e.stderr || e.message).slice(0, 1200) }); }
});
app.post("/api/servers/:id/stop", requireAuth, async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) return res.status(404).json({ error: "الخادم غير موجود" });
  try {
    if (await containerExists(s.id)) await docker(["stop", "-t", "10", containerName(s.id)]);
    res.json({ ok: true, server: await snapshot(s) });
  } catch (e) { res.status(500).json({ error: String(e.stderr || e.message).slice(0, 1200) }); }
});
app.post("/api/servers/:id/restart", requireAuth, async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) return res.status(404).json({ error: "الخادم غير موجود" });
  try {
    if (await containerExists(s.id)) await docker(["restart", "-t", "10", containerName(s.id)]);
    else return res.status(409).json({ error: "أنشئ الحاوية بتشغيل الخادم أولاً" });
    res.json({ ok: true, server: await snapshot(s) });
  } catch (e) { res.status(500).json({ error: String(e.stderr || e.message).slice(0, 1200) }); }
});
app.delete("/api/servers/:id", requireAuth, async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) return res.status(404).json({ error: "الخادم غير موجود" });
  try {
    if (await containerExists(s.id)) await docker(["rm", "-f", containerName(s.id)]);
    fs.rmSync(serverDir(s.id), { recursive: true, force: true });
    writeDb(readDb().filter(x => x.id !== s.id));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.stderr || e.message).slice(0, 1200) }); }
});
app.get("/api/servers/:id/logs", requireAuth, async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) return res.status(404).json({ error: "الخادم غير موجود" });
  try {
    const tail = Math.min(1000, Math.max(20, Number(req.query.tail || 200)));
    const { stdout, stderr } = await docker(["logs", "--tail", String(tail), containerName(s.id)], 20000);
    res.json({ logs: (stdout + stderr).slice(-100000) });
  } catch (e) { res.json({ logs: String(e.stderr || e.message).slice(-10000) }); }
});
app.post("/api/servers/:id/upload", requireAuth, upload.single("file"), async (req, res) => {
  const s = getServer(req.params.id);
  if (!s) {
    if (req.file) fs.rmSync(req.file.path, { force: true });
    return res.status(404).json({ error: "الخادم غير موجود" });
  }
  if (!req.file || !String(req.file.originalname).toLowerCase().endsWith(".zip")) {
    if (req.file) fs.rmSync(req.file.path, { force: true });
    return res.status(400).json({ error: "ارفع ملف ZIP فقط" });
  }
  try {
    await extract(req.file.path, { dir: serverDir(s.id) });
    res.json({ ok: true, message: "تم استخراج الملفات" });
  } catch (e) { res.status(400).json({ error: "تعذر استخراج ZIP: " + e.message }); }
  finally { fs.rmSync(req.file.path, { force: true }); }
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(400).json({ error: err.message || "طلب غير صالح" });
});

app.listen(PORT, "0.0.0.0", () => console.log("Edwin API listening on " + PORT));