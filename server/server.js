"use strict";

const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const multer = require("multer");
const extract = require("extract-zip");
const archiver = require("archiver");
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
const MAX_SERVERS = Math.max(0, Number(process.env.EDWIN_MAX_SERVERS ?? 0));
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.EDWIN_MAX_UPLOAD_MB || 100));
const MEMORY_LIMIT = process.env.EDWIN_CONTAINER_MEMORY || "512m";
const CPU_LIMIT = String(Math.max(0.1, Number(process.env.EDWIN_CONTAINER_CPUS || 1)));
const loginAttempts = new Map();
const runtimes = {
  node: { defaultVersion: "22", versions: { "20": "node:20-alpine", "22": "node:22-alpine", "24": "node:24-alpine" }, command: "node index.js" },
  python: { defaultVersion: "3.12", versions: { "3.11": "python:3.11-alpine", "3.12": "python:3.12-alpine", "3.13": "python:3.13-alpine" }, command: "python main.py" },
  bun: { defaultVersion: "1", versions: { "1": "oven/bun:1-alpine" }, command: "bun run index.ts" }
};
function runtimeImage(runtime, version) {
  const spec = runtimes[runtime];
  return spec && spec.versions[String(version)] ? spec.versions[String(version)] : null;
}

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
  secure: process.env.EDWIN_COOKIE_SECURE === "true",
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
async function formatUptime(startedAt) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "—";
  let seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const days = Math.floor(seconds / 86400); seconds %= 86400;
  const hours = Math.floor(seconds / 3600); seconds %= 3600;
  const minutes = Math.floor(seconds / 60); seconds %= 60;
  return (days ? days + "d " : "") + hours + "h " + minutes + "m " + seconds + "s";
}
async function snapshot(s) {
  const running = await containerRunning(s.id);
  let status = running ? "running" : "stopped";
  let uptime = "—";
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
    try {
      const { stdout } = await docker(["inspect", "-f", "{{.State.StartedAt}}", containerName(s.id)], 15000);
      uptime = await formatUptime(stdout.trim());
    } catch {}
  }
  return { ...s, status, running, uptime, stats };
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
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const attempt = loginAttempts.get(ip) || { count: 0, until: 0 };
  if (attempt.until > Date.now()) return res.status(429).json({ error: "محاولات كثيرة؛ انتظر 60 ثانية" });
  const supplied = String(req.body?.password || "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    attempt.count += 1;
    if (attempt.count >= 5) { attempt.count = 0; attempt.until = Date.now() + 60000; }
    loginAttempts.set(ip, attempt);
    return res.status(401).json({ error: "كلمة المرور غير صحيحة" });
  }
  loginAttempts.delete(ip);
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
  if (MAX_SERVERS > 0 && rows.length >= MAX_SERVERS) return res.status(429).json({ error: "وصلت إلى الحد الأقصى للخوادم المحدد في إعدادات Edwin" });
  const name = String(req.body?.name || "").trim().slice(0, 48);
  const runtime = String(req.body?.runtime || "node");
  const version = String(req.body?.version || runtimes[runtime]?.defaultVersion || "");
  const command = String(req.body?.command || runtimes[runtime]?.command || "").trim().slice(0, 500);
  if (!name) return res.status(400).json({ error: "اكتب اسم الخادم" });
  const image = runtimeImage(runtime, version);
  if (!image) return res.status(400).json({ error: "لغة التشغيل أو إصدارها غير مدعوم" });
  if (!command || /[\u0000-\u0008]/.test(command)) return res.status(400).json({ error: "أمر التشغيل غير صالح" });
  const id = crypto.randomBytes(6).toString("hex");
  const row = { id, name, runtime, version, image, command, env: {}, memory: MEMORY_LIMIT, cpus: CPU_LIMIT, createdAt: new Date().toISOString() };
  fs.mkdirSync(serverDir(id), { recursive: true });
  rows.push(row);
  writeDb(rows);
  res.status(201).json({ server: await snapshot(row) });
});
app.post("/api/servers/:id/startup", requireAuth, async (req, res) => {
  const current = getServer(req.params.id);
  if (!current) return res.status(404).json({ error: "الخادم غير موجود" });
  const runtime = String(req.body?.runtime || current.runtime);
  const version = String(req.body?.version || current.version || runtimes[runtime]?.defaultVersion || "");
  const command = String(req.body?.command || "").trim().slice(0, 500);
  const rawEnv = req.body?.env && typeof req.body.env === "object" && !Array.isArray(req.body.env) ? req.body.env : {};
  const entries = Object.entries(rawEnv);
  const image = runtimeImage(runtime, version);
  if (!image) return res.status(400).json({ error: "لغة التشغيل أو إصدارها غير مدعوم" });
  if (!command || /[\u0000-\u0008]/.test(command)) return res.status(400).json({ error: "أمر التشغيل غير صالح" });
  if (entries.length > 64 || entries.some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || String(v).length > 4096)) {
    return res.status(400).json({ error: "متغيرات البيئة غير صالحة أو تجاوزت الحد" });
  }
  const memory = String(req.body?.memory || current.memory || MEMORY_LIMIT).trim();
  const memoryMatch = memory.match(/^([0-9]+)(m|g)$/i);
  const memoryMb = memoryMatch ? Number(memoryMatch[1]) * (memoryMatch[2].toLowerCase() === "g" ? 1024 : 1) : 0;
  const cpus = Number(req.body?.cpus ?? current.cpus ?? CPU_LIMIT);
  if (!memoryMatch || memoryMb < 64 || memoryMb > 65536 || !Number.isFinite(cpus) || cpus < 0.1 || cpus > 8) {
    return res.status(400).json({ error: "حدود RAM أو CPU غير صالحة (RAM بين 64MB و64GB، وCPU بين 0.1 و8)" });
  }
  const updated = { ...current, runtime, version, image, command, env: Object.fromEntries(entries.map(([k,v]) => [k, String(v)])), memory, cpus: String(cpus) };
  try {
    if (await containerExists(current.id)) await docker(["rm", "-f", containerName(current.id)]);
    writeDb(readDb().map(s => s.id === current.id ? updated : s));
    res.json({ ok: true, server: await snapshot(updated) });
  } catch (e) { res.status(500).json({ error: String(e.stderr || e.message).slice(0, 1200) }); }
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
        "--label", "app.edwin.managed=true", "--memory", s.memory || MEMORY_LIMIT, "--cpus", String(s.cpus || CPU_LIMIT),
        "--pids-limit", "256", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--init", "--network", "bridge",
        ...Object.entries(s.env || {}).flatMap(([key, value]) => ["-e", key + "=" + value]),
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


function projectPath(id, relativePath = "") {
  const root = path.resolve(serverDir(id));
  const rel = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (rel.includes("\0")) throw new Error("مسار غير صالح");
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error("المسار خارج مجلد الخادم");
  let current = root;
  const parts = rel.split("/").filter(Boolean);
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("الروابط الرمزية غير مسموحة في مدير الملفات");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return target;
}
function requireProject(req, res) {
  const s = getServer(req.params.id);
  if (!s) { res.status(404).json({ error: "الخادم غير موجود" }); return null; }
  return s;
}
app.get("/api/servers/:id/files", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const dir = projectPath(s.id, req.query.path || "");
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return res.status(404).json({ error: "المجلد غير موجود" });
    const items = fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
      const full = projectPath(s.id, path.posix.join(String(req.query.path || "").replace(/\\/g, "/"), entry.name));
      const stat = fs.statSync(full);
      return { name: entry.name, path: path.posix.join(String(req.query.path || "").replace(/\\/g, "/"), entry.name), isDir: entry.isDirectory(), size: stat.size };
    }).sort((a,b) => Number(b.isDir)-Number(a.isDir) || a.name.localeCompare(b.name));
    res.json({ path: String(req.query.path || ""), items });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/servers/:id/files/read", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const file = projectPath(s.id, req.query.path || "");
    const stat = fs.statSync(file);
    if (!stat.isFile()) return res.status(400).json({ error: "المسار ليس ملفاً" });
    if (stat.size > 1024 * 1024) return res.status(413).json({ error: "الملف أكبر من 1MB؛ لا يمكن فتحه في المحرر" });
    res.json({ path: String(req.query.path || ""), content: fs.readFileSync(file, "utf8") });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/servers/:id/files/write", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const relative = String(req.body?.path || "");
    if (!relative || relative.endsWith("/")) return res.status(400).json({ error: "حدد مسار الملف" });
    const file = projectPath(s.id, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    projectPath(s.id, path.relative(serverDir(s.id), path.dirname(file)));
    const content = String(req.body?.content ?? "");
    if (Buffer.byteLength(content, "utf8") > 1024 * 1024) return res.status(413).json({ error: "الحد الأقصى للملف النصي 1MB" });
    fs.writeFileSync(file, content, { mode: 0o600 });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/servers/:id/files/create", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const relative = String(req.body?.path || "");
    if (!relative) return res.status(400).json({ error: "اكتب اسم الملف أو المجلد" });
    const target = projectPath(s.id, relative);
    if (fs.existsSync(target)) return res.status(409).json({ error: "المسار موجود بالفعل" });
    if (req.body?.type === "directory") fs.mkdirSync(target, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "", { flag: "wx", mode: 0o600 });
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/servers/:id/files/download", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const file = projectPath(s.id, req.query.path || "");
    const stat = fs.statSync(file);
    if (!stat.isFile()) return res.status(400).json({ error: "المسار ليس ملفاً" });
    res.download(file, path.basename(file));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/servers/:id/files/delete", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const relative = String(req.body?.path || "").replace(/\\/g, "/");
    if (!relative || path.posix.normalize(relative) === "." || path.posix.normalize(relative) === "/") {
      return res.status(400).json({ error: "لا يمكن حذف مجلد المشروع الرئيسي" });
    }
    const target = projectPath(s.id, relative);
    if (!fs.existsSync(target)) return res.status(404).json({ error: "المسار غير موجود" });
    fs.rmSync(target, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/servers/:id/files/upload", requireAuth, upload.single("file"), (req, res) => {
  try {
    const s = requireProject(req, res);
    if (!s) { if (req.file) fs.rmSync(req.file.path, { force: true }); return; }
    if (!req.file) return res.status(400).json({ error: "اختر ملفاً" });
    const folder = projectPath(s.id, req.body?.path || "");
    fs.mkdirSync(folder, { recursive: true });
    const name = path.basename(req.file.originalname).replace(/[\\x00-\\x1f]/g, "_");
    if (!name || name === "." || name === "..") return res.status(400).json({ error: "اسم الملف غير صالح" });
    const target = projectPath(s.id, path.posix.join(String(req.body?.path || ""), name));
    if (fs.existsSync(target)) return res.status(409).json({ error: "يوجد ملف بالاسم نفسه" });
    fs.renameSync(req.file.path, target);
    res.json({ ok: true, name });
  } catch (e) { res.status(400).json({ error: e.message }); }
  finally { if (req.file && fs.existsSync(req.file.path)) fs.rmSync(req.file.path, { force: true }); }
});


function pluginRoot(id) { return path.join(serverDir(id), "plugins"); }
function pluginSlug(value) {
  const slug = String(value || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!slug) throw new Error("اسم الإضافة غير صالح");
  return slug;
}
function readPlugins(id) {
  const root = pluginRoot(id);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => {
    const file = path.join(root, x.name, ".edwin-plugin.json");
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { id: x.name, name: x.name, enabled: false, installed: true }; }
  });
}
app.get("/api/servers/:id/plugins", requireAuth, (req, res) => {
  const s = requireProject(req, res); if (!s) return;
  res.json({ plugins: readPlugins(s.id) });
});
app.post("/api/servers/:id/plugins", requireAuth, upload.single("file"), async (req, res) => {
  const s = requireProject(req, res);
  if (!s) { if (req.file) fs.rmSync(req.file.path, { force: true }); return; }
  if (!req.file || !String(req.file.originalname).toLowerCase().endsWith(".zip")) {
    if (req.file) fs.rmSync(req.file.path, { force: true });
    return res.status(400).json({ error: "ارفع إضافة بصيغة ZIP" });
  }
  let target;
  try {
    const slug = pluginSlug(path.basename(req.file.originalname, path.extname(req.file.originalname)));
    const root = pluginRoot(s.id);
    target = path.join(root, slug);
    if (fs.existsSync(target)) return res.status(409).json({ error: "الإضافة مثبتة بالفعل؛ احذفها قبل إعادة التثبيت" });
    fs.mkdirSync(root, { recursive: true });
    const staging = path.join(root, "." + slug + "-" + crypto.randomBytes(4).toString("hex"));
    fs.mkdirSync(staging, { recursive: true });
    try {
      let expandedBytes = 0;
      let entryCount = 0;
      await extract(req.file.path, {
        dir: staging,
        onEntry(entry) {
          entryCount += 1;
          expandedBytes += Number(entry.uncompressedSize || 0);
          if (entryCount > 2000 || expandedBytes > 200 * 1024 * 1024) throw new Error("الإضافة تتجاوز حدود الملفات أو الحجم بعد فك الضغط");
          const entryPath = String(entry.fileName || "").replace(/\\\\/g, "/");
          const resolved = path.resolve(staging, entryPath);
          if (entryPath.startsWith("/") || entryPath.split("/").includes("..") || (resolved !== staging && !resolved.startsWith(staging + path.sep))) {
            throw new Error("الأرشيف يحتوي على مسار غير آمن");
          }
        }
      });
      const manifestPath = path.join(staging, "edwin-plugin.json");
      let manifest = { name: slug, version: "1.0.0", description: "", enabled: false };
      if (fs.existsSync(manifestPath)) {
        const supplied = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        manifest = { name: String(supplied.name || slug).slice(0, 80), version: String(supplied.version || "1.0.0").slice(0, 32), description: String(supplied.description || "").slice(0, 300), enabled: false };
      }
      manifest.id = slug;
      manifest.installedAt = new Date().toISOString();
      fs.writeFileSync(path.join(staging, ".edwin-plugin.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      fs.renameSync(staging, target);
      res.status(201).json({ ok: true, plugin: manifest, warning: "تم تثبيت ملفات الإضافة فقط؛ لا يتم تشغيل كود الإضافة تلقائياً." });
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  } catch (e) { res.status(400).json({ error: "تعذر تثبيت الإضافة: " + e.message }); }
  finally { if (req.file && fs.existsSync(req.file.path)) fs.rmSync(req.file.path, { force: true }); }
});
app.get("/api/servers/:id/plugins/:pluginId/download", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const id = pluginSlug(req.params.pluginId);
    const dir = path.join(pluginRoot(s.id), id);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return res.status(404).json({ error: "الإضافة غير موجودة" });
    res.attachment(id + ".zip");
    const archive = archiver("zip", { zlib: { level: 8 } });
    archive.on("error", error => {
      if (!res.headersSent) res.status(500).json({ error: "تعذر تجهيز ملف الإضافة" });
      else res.destroy(error);
    });
    archive.pipe(res);
    archive.directory(dir, false);
    archive.finalize();
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/servers/:id/plugins/:pluginId/toggle", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const id = pluginSlug(req.params.pluginId);
    const file = path.join(pluginRoot(s.id), id, ".edwin-plugin.json");
    if (!fs.existsSync(file)) return res.status(404).json({ error: "الإضافة غير موجودة" });
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    meta.enabled = req.body?.enabled === true;
    fs.writeFileSync(file, JSON.stringify(meta, null, 2), { mode: 0o600 });
    res.json({ ok: true, plugin: meta });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete("/api/servers/:id/plugins/:pluginId", requireAuth, (req, res) => {
  try {
    const s = requireProject(req, res); if (!s) return;
    const id = pluginSlug(req.params.pluginId);
    const dir = path.join(pluginRoot(s.id), id);
    if (!fs.existsSync(dir)) return res.status(404).json({ error: "الإضافة غير موجودة" });
    fs.rmSync(dir, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/servers/:id/dashboard/detect", requireAuth, (req, res) => {
  const project = requireProject(req, res); if (!project) return;
  const candidates = ["dashboard.html", "dashboard/index.html", "public/dashboard.html", "public/index.html", "web/index.html", "index.html"];
  const found = candidates.filter(relative => {
    try { return fs.statSync(projectPath(project.id, relative)).isFile(); } catch { return false; }
  });
  res.json({ found, primary: found[0] || null });
});
app.post("/api/servers/:id/dashboard", requireAuth, (req, res) => {
  const rows = readDb();
  const index = rows.findIndex(x => x.id === req.params.id);
  if (index < 0) return res.status(404).json({ error: "الخادم غير موجود" });
  const raw = String(req.body?.url || "").trim();
  let url = "";
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      url = parsed.toString();
    } catch { return res.status(400).json({ error: "رابط لوحة التحكم غير صالح؛ استخدم HTTP أو HTTPS" }); }
  }
  rows[index] = { ...rows[index], dashboardUrl: url };
  writeDb(rows);
  res.json({ ok: true, dashboardUrl: url });
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(400).json({ error: err.message || "طلب غير صالح" });
});

app.listen(PORT, "0.0.0.0", () => console.log("Edwin API listening on " + PORT));