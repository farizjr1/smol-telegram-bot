#!/usr/bin/env node
// Bot Telegram pengendali api-server MyPortofolio di smol machine.
// Node stdlib only (fetch bawaan). Long polling. Perintah allowlist,
// tanpa eksekusi shell bebas. Config: .env di direktori yang sama
// (TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID).
import { execSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, unlinkSync, createWriteStream } from "node:fs";
import { createGzip } from "node:zlib";
import tls from "node:tls";
import dns from "node:dns/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = dirname(fileURLToPath(import.meta.url));
const API_LOG = "/workspace/api.log";
const RUN_API = "/workspace/run-api.sh";
const APP_DIR = "/workspace/app";
const LOCAL_HEALTH = "http://127.0.0.1:8080/api/healthz";
const PUBLIC_HEALTH = "https://api.flutce.app/api/healthz";
const TENEO_DIR = "/workspace/teneo";
const TENEO_LOG = TENEO_DIR + "/teneo.log";
const TENEO_RUN = TENEO_DIR + "/run-teneo.sh";
const TENEO_ENABLED = TENEO_DIR + "/enabled";
const HELP = [
  "Perintah:",
  "/status - uptime, load, RAM, disk, proses API, healthz",
  "/health - cek healthz lokal + publik",
  "/restart - restart api-server",
  "/logs [n|file] - n baris terakhir log API (default 30), atau file = kirim 500 baris terakhir sebagai dokumen (secret disensor)",
  "/update - cek commit terpasang vs origin/main (read-only)",
  "/teneo status|start|stop|logs - kontrol Teneo Beacon",
  "/deploy [force] - update API dari origin/main (build+restart, rollback kalau gagal)",
  "/credit - sisa kredit smol (butuh SMOL_API_KEY di .env bot)",
  "/backup - backup MongoDB, file .json.gz dikirim ke Telegram sebagai dokumen",
  "/domain - cek DNS/HTTPS/SSL flutce.app + api.flutce.app",
  "/machine restart [confirm] - restart machine via API smol (butuh SMOL_API_KEY)",
  "/help - bantuan ini",
].join("\n");

function loadEnv() {
  const env = {};
  try {
    for (const line of readFileSync(join(BASE, ".env"), "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || !t.includes("=")) continue;
      const i = t.indexOf("=");
      env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return env;
}

export function redact(text) {
  return text
    .replace(/mongodb(\+srv)?:\/\/\S+/g, "mongodb://[redacted]")
    .replace(/(token|secret|password|api[_-]?key)["']?\s*[:=]\s*["']?\S+/gi, "$1=[redacted]")
    .replace(/re_[A-Za-z0-9_]{10,}/g, "[redacted]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[redacted]");
}

export const MAX_DOC_BYTES = 50 * 1024 * 1024; // batas dokumen bot Telegram
export const docTooLarge = (size) => size > MAX_DOC_BYTES;
export const fmtSize = (size) =>
  size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(2)} MB` : `${(size / 1024).toFixed(1)} KB`;
export const backupCaption = (stamp, cols, total, size) =>
  `🗄️ Backup MongoDB MyPortofolio\nTanggal: ${stamp} UTC\n${cols} collection, ${total} dokumen, ${fmtSize(size)} (gzip)`;

function sh(cmd, timeout = 15000) {
  try {
    return execSync(cmd, { timeout, encoding: "utf8" }).trim();
  } catch (e) {
    return ((e.stdout || "") + (e.stderr || "")).trim();
  }
}

async function httpGet(url, timeoutMs = 10000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return [r.status, (await r.text()).slice(0, 500)];
  } catch (e) {
    return [null, String(e.name || e)];
  }
}

async function healthOk() {
  const [code, body] = await httpGet(LOCAL_HEALTH, 5000);
  return code === 200 && body.includes("ok");
}

const apiPids = () =>
  sh("pgrep -f 'api-server/dist/index.mjs' || true").split(/\s+/).filter((p) => /^\d+$/.test(p));
const supervisorAlive = () => sh("pgrep -f 'run-api[.]sh' || true").length > 0;

function reviveApi() {
  if (!supervisorAlive()) {
    spawn("setsid", ["nohup", RUN_API], { detached: true, stdio: "ignore" }).unref();
    return "supervisor mati, run-api.sh dijalankan ulang";
  }
  const pids = apiPids();
  if (pids.length) {
    sh(`kill ${pids.join(" ")}`);
    return "proses node dimatikan, supervisor akan restart";
  }
  return "supervisor hidup tapi node tidak ada, menunggu supervisor restart";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cmdStatus() {
  const pids = apiPids();
  const [code, body] = await httpGet(LOCAL_HEALTH, 5000);
  return [
    `Uptime: ${sh("uptime -p 2>/dev/null || uptime")}`,
    `Load: ${sh("cut -d' ' -f1-3 /proc/loadavg")}`,
    `RAM: ${sh("free -m | awk 'NR==2{printf \"%s/%s MB terpakai\", $3, $2}'")}`,
    `Disk: ${sh("df -h /workspace | awk 'NR==2{printf \"%s/%s (%s)\", $3, $2, $5}'")}`,
    `Proses API: ${pids.length ? `jalan (pid ${pids.join(", ")})` : "TIDAK jalan"}`,
    `Supervisor: ${supervisorAlive() ? "hidup" : "MATI"}`,
    `Healthz lokal: HTTP ${code} ${body.slice(0, 60)}`,
  ].join("\n");
}

async function cmdHealth() {
  const [c1, b1] = await httpGet(LOCAL_HEALTH);
  const [c2, b2] = await httpGet(PUBLIC_HEALTH, 20000);
  return `Lokal: HTTP ${c1} ${b1.slice(0, 60)}\nPublik api.flutce.app: HTTP ${c2} ${b2.slice(0, 60)}`;
}

async function cmdRestart() {
  const action = reviveApi();
  for (let i = 0; i < 12; i++) {
    await sleep(2000);
    if (await healthOk()) return `Restart: ${action}. API sehat lagi.`;
  }
  return `Restart: ${action}. Tapi healthz belum OK setelah 24 detik, cek /logs.`;
}

async function cmdLogs(arg, bot, chatId) {
  if ((arg || "").trim().toLowerCase() === "file") {
    const text = redact(sh(`tail -n 500 ${API_LOG} 2>/dev/null || echo '(log tidak ditemukan)'`));
    const name = `api-log-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.txt`;
    if (bot && chatId) {
      const sent = await bot.sendDocument(chatId, Buffer.from(text), name,
        "📄 Log API 500 baris terakhir (secret disensor)");
      return sent ? "Log terkirim sebagai dokumen di atas." : "Gagal mengirim dokumen log, coba /logs biasa.";
    }
    return text.slice(-3500);
  }
  let n = parseInt(arg, 10);
  if (!Number.isFinite(n)) n = 30;
  n = Math.max(1, Math.min(100, n));
  return redact(sh(`tail -n ${n} ${API_LOG} 2>/dev/null || echo '(log tidak ditemukan)'`)).slice(-3500);
}

function cmdUpdate() {
  const cur = sh(`git -C ${APP_DIR} rev-parse --short HEAD 2>/dev/null`);
  const remote = sh(`git -C ${APP_DIR} ls-remote origin main 2>/dev/null | cut -c1-7`, 30000);
  if (!cur || !remote) return `Commit terpasang: ${cur || "?"}\norigin/main: ${remote || "(gagal cek)"}`;
  return `Commit terpasang: ${cur}\norigin/main: ${remote}\n` +
    (cur === remote ? "Sudah terbaru." : "Ada update di main (belum dideploy).");
}

const teneoPids = () =>
  sh("pgrep -f 'teneo-beacon --quiet' || true").split(/\s+/).filter((p) => /^\d+$/.test(p));
const stripAnsi = (t) => t.replace(/\x1b\[[0-9;]*m/g, "");

function cmdTeneo(arg) {
  const sub = (arg || "status").trim().split(/\s+/)[0].toLowerCase();
  if (sub === "status") {
    const pids = teneoPids();
    const tail = stripAnsi(sh(`tail -n 60 ${TENEO_LOG} 2>/dev/null || true`));
    const pair = tail.match(/hub\.teneo\.pro\/pair\?code=[A-Z0-9]+/g);
    const paired = /paired|connected|online|earning/i.test(tail) && !/pairing required/i.test(tail.split("\n").slice(-5).join("\n"));
    return [
      `Teneo Beacon: ${pids.length ? `jalan (pid ${pids.join(", ")})` : "tidak jalan"}`,
      `Versi: ${sh(`${TENEO_DIR}/teneo-beacon --version 2>/dev/null || echo ?`)}`,
      pair && pids.length ? `Pairing (kode berlaku 300 detik, ambil yang terbaru via /teneo logs): https://${pair[pair.length - 1]}` : (paired ? "Status log: terhubung/paired." : "Belum paired atau status belum terbaca, cek /teneo logs."),
    ].join("\n");
  }
  if (sub === "start") {
    sh(`touch ${TENEO_ENABLED}`);
    if (!teneoPids().length && !sh("pgrep -f 'run-teneo[.]sh' || true"))
      spawn("setsid", ["nohup", TENEO_RUN], { detached: true, stdio: "ignore" }).unref();
    return "Teneo Beacon dinyalakan. Tunggu ~30 detik lalu /teneo status; kalau belum paired, link pairing ada di /teneo logs.";
  }
  if (sub === "stop") {
    sh(`rm -f ${TENEO_ENABLED}`);
    const pids = teneoPids();
    if (pids.length) sh(`kill ${pids.join(" ")}`);
    return "Teneo Beacon dimatikan (tidak akan restart otomatis sampai /teneo start).";
  }
  if (sub === "logs") {
    return redact(stripAnsi(sh(`tail -n 40 ${TENEO_LOG} 2>/dev/null || echo '(log teneo tidak ditemukan)'`))).slice(-3500);
  }
  return "Pakai: /teneo status | start | stop | logs";
}


// ---------- fitur tambahan ----------
const STATE_FILE = join(BASE, "state.json");
const loadState = () => { try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; } };
const saveState = (st) => { try { writeFileSync(STATE_FILE, JSON.stringify(st)); } catch {} };
const BOT_ENV = loadEnv();

function run(cmd, args, cwd, timeoutMs = 600000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: String(e) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out: out.slice(-2000) }); });
  });
}

let deploying = false;
async function cmdDeploy(arg, notify, bot, chatId) {
  if (deploying) return "Deploy sedang berjalan, tunggu selesai.";
  deploying = true;
  const deployLog = [];
  const say = async (t) => { deployLog.push(t); if (notify) await notify(t); };
  const finish = async (text) => {
    deployLog.push(text);
    if (bot && chatId) {
      const name = `deploy-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.log`;
      await bot.sendDocument(chatId, Buffer.from(redact(deployLog.join("\n"))), name,
        "📄 Log deploy (secret disensor)").catch(() => false);
    }
    return text;
  };
  const loggedRun = async (...a) => {
    const res = await run(...a);
    deployLog.push(`$ ${a[0]} ${(a[1] || []).join(" ")} (exit ${res.code})\n${redact(res.out)}`);
    return res;
  };
  try {
    const dirty = sh(`git -C ${APP_DIR} status --porcelain`);
    if (dirty) return finish("Deploy batal: working tree /workspace/app kotor:\n" + dirty.slice(0, 500));
    const prev = sh(`git -C ${APP_DIR} rev-parse HEAD`);
    await say(`Deploy mulai. Commit sekarang ${prev.slice(0, 7)}, fetch origin...`);
    let r = await loggedRun("git", ["fetch", "origin", "main"], APP_DIR, 120000);
    if (r.code !== 0) return finish("Deploy gagal di git fetch:\n" + redact(r.out));
    const remote = sh(`git -C ${APP_DIR} rev-parse origin/main`);
    if (remote === prev && arg !== "force")
      return finish(`Sudah terbaru di ${prev.slice(0, 7)}. Pakai /deploy force untuk rebuild+restart.`);
    const buildRestart = async (label) => {
      await say(`${label}: pnpm install...`);
      r = await loggedRun("pnpm", ["install", "--frozen-lockfile"], APP_DIR);
      if (r.code !== 0) throw new Error("pnpm install gagal:\n" + redact(r.out));
      await say(`${label}: build api-server...`);
      r = await loggedRun("pnpm", ["--filter", "@workspace/api-server...", "build"], APP_DIR);
      if (r.code !== 0) throw new Error("build gagal:\n" + redact(r.out));
      await say(`${label}: restart API...`);
      reviveApi();
      for (let i = 0; i < 30; i++) { await sleep(2000); if (await healthOk()) return; }
      throw new Error("healthz tidak OK 60 detik setelah restart");
    };
    try {
      r = await loggedRun("git", ["merge", "--ff-only", "origin/main"], APP_DIR, 60000);
      if (r.code !== 0) return finish("Deploy batal: tidak bisa fast-forward (diverged):\n" + redact(r.out));
      await buildRestart(`Deploy ${remote.slice(0, 7)}`);
      return finish(`✅ Deploy selesai: ${prev.slice(0, 7)} -> ${remote.slice(0, 7)}, healthz OK.`);
    } catch (e) {
      await say(`⚠️ Deploy gagal (${e.message.slice(0, 300)}). Rollback ke ${prev.slice(0, 7)}...`);
      await loggedRun("git", ["reset", "--hard", prev], APP_DIR, 60000);
      try {
        await buildRestart("Rollback");
        return finish(`Deploy gagal, rollback ke ${prev.slice(0, 7)} berhasil, API sehat.`);
      } catch (e2) {
        return finish(`Deploy gagal DAN rollback bermasalah: ${e2.message.slice(0, 500)} Cek /logs.`);
      }
    }
  } finally { deploying = false; }
}

function mongoUri() {
  try {
    for (const line of readFileSync("/workspace/.api-env", "utf8").split("\n")) {
      const m = line.match(/^\s*MONGODB_URI\s*=\s*(.+)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return null;
}

async function mongoClient() {
  const uri = mongoUri();
  if (!uri) throw new Error("MONGODB_URI tidak ditemukan di .api-env");
  const require = createRequire(join(APP_DIR, "package.json"));
  let MongoClient;
  try { ({ MongoClient } = require("mongodb")); }
  catch {
    const pnpmDir = join(APP_DIR, "node_modules/.pnpm");
    const dir = readdirSync(pnpmDir).find((d) => d.startsWith("mongodb@"));
    if (!dir) throw new Error("driver mongodb tidak ditemukan di node_modules app");
    ({ MongoClient } = require(join(pnpmDir, dir, "node_modules/mongodb")));
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  return client;
}

async function cmdBackup(bot, chatId) {
  const client = await mongoClient();
  try {
    const db = client.db();
    const cols = await db.listCollections().toArray();
    const dump = {};
    let total = 0;
    for (const c of cols) {
      dump[c.name] = await db.collection(c.name).find({}).toArray();
      total += dump[c.name].length;
    }
    mkdirSync("/workspace/backups", { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const file = `/workspace/backups/mongo-${stamp}.json.gz`;
    await new Promise((resolve, reject) => {
      const gz = createGzip();
      const ws = createWriteStream(file, { mode: 0o600 });
      gz.pipe(ws); gz.on("error", reject); ws.on("error", reject); ws.on("finish", resolve);
      gz.end(JSON.stringify(dump));
    });
    const files = readdirSync("/workspace/backups").filter((f) => f.startsWith("mongo-")).sort();
    while (files.length > 7) unlinkSync(join("/workspace/backups", files.shift()));
    const size = statSync(file).size;
    const caption = backupCaption(stamp, cols.length, total, size);
    if (bot && chatId) {
      if (docTooLarge(size))
        return `✅ Backup selesai: ${file}\n${cols.length} collection, ${total} dokumen, ${fmtSize(size)} (gzip). File melebihi batas dokumen Telegram 50 MB, jadi tidak diunggah; file tetap tersimpan di machine.`;
      const sent = await bot.sendDocument(chatId, readFileSync(file),
        `mongo-backup-${stamp}.json.gz`, caption);
      return sent
        ? `✅ Backup selesai dan file-nya terkirim sebagai dokumen di atas.\n${cols.length} collection, ${total} dokumen, ${fmtSize(size)} (gzip). Salinan juga tersimpan di ${file}.`
        : `✅ Backup selesai: ${file}\n${cols.length} collection, ${total} dokumen, ${fmtSize(size)} (gzip). Tapi unggahan dokumen ke Telegram gagal, file tetap tersimpan di machine.`;
    }
    return `✅ Backup selesai: ${file}\n${cols.length} collection, ${total} dokumen, ${fmtSize(size)} (gzip).`;
  } finally { await client.close().catch(() => {}); }
}

async function smolApi(path, method = "GET") {
  const key = BOT_ENV.SMOL_API_KEY;
  if (!key) return null;
  const r = await fetch(`https://api.smolmachines.com${path}`, {
    method, headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text: text.slice(0, 800) };
}
const SMOL_SETUP = "SMOL_API_KEY belum diisi di .env bot. Ambil API key di console smolmachines (/console/keys), tambahkan baris SMOL_API_KEY=... ke /workspace/telegram-bot/.env di machine, lalu restart bot. Jangan kirim key lewat Telegram/chat.";

async function cmdCredit() {
  if (!BOT_ENV.SMOL_API_KEY) return SMOL_SETUP;
  for (const path of ["/v1/account", "/v1/account/usage", "/v1/usage"]) {
    try {
      const r = await smolApi(path);
      if (r && r.status === 200) return `Kredit/usage smol (${path}):\n` + redact(JSON.stringify(r.json, null, 1)).slice(0, 1500);
    } catch {}
  }
  return "Gagal membaca account/usage dari API smol (endpoint tidak merespons 200). Cek manual di console /console/usage.";
}

function certExpiry(host) {
  return new Promise((resolve) => {
    const sock = tls.connect(443, host, { servername: host, timeout: 10000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      resolve(cert && cert.valid_to ? new Date(cert.valid_to) : null);
    });
    sock.on("error", () => resolve(null));
    sock.on("timeout", () => { sock.destroy(); resolve(null); });
  });
}

async function cmdDomain() {
  const lines = [];
  for (const host of ["flutce.app", "api.flutce.app"]) {
    let ip = "?";
    try { ip = (await dns.lookup(host)).address; } catch {}
    const [code] = await httpGet(`https://${host}/`, 15000);
    const exp = await certExpiry(host);
    const days = exp ? Math.floor((exp - Date.now()) / 86400000) : null;
    lines.push(`${host}: DNS ${ip}, HTTPS ${code}, sertifikat ${exp ? `berlaku s.d. ${exp.toISOString().slice(0, 10)} (${days} hari)` : "tidak terbaca"}`);
  }
  try {
    const r = await fetch("https://rdap.org/domain/flutce.app", { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json();
      const ev = (j.events || []).find((e) => e.eventAction === "expiration");
      if (ev) lines.push(`Domain flutce.app kedaluwarsa: ${ev.eventDate.slice(0, 10)} (${Math.floor((new Date(ev.eventDate) - Date.now()) / 86400000)} hari)`);
    }
  } catch {}
  return lines.join("\n");
}

async function cmdMachine(arg) {
  if (!BOT_ENV.SMOL_API_KEY) return SMOL_SETUP;
  const id = BOT_ENV.SMOL_MACHINE_ID;
  if (!id) return "SMOL_MACHINE_ID belum diisi di .env bot.";
  if ((arg || "").trim() !== "restart confirm")
    return "⚠️ Restart machine akan mematikan API, bot ini, dan Teneo. Supervisor TIDAK bangun otomatis setelah machine restart penuh, jadi bot+API harus dinyalakan manual lagi (console smol / minta Muse). Kalau yakin, kirim: /machine restart confirm";
  const r = await smolApi(`/v1/machines/${id}/restart`, "POST").catch((e) => ({ status: 0, text: String(e.name) }));
  if (r.status >= 200 && r.status < 300) return "Restart machine diminta ke API smol. Bot akan mati sebentar lagi; nyalakan supervisor manual setelah machine siap.";
  return `Restart via API gagal (HTTP ${r.status}): ${redact(r.text || "")}. Endpoint restart mungkin tidak tersedia; pakai console smol.`;
}

function contactEventsSince(sinceMs) {
  const events = [];
  try {
    for (const line of sh(`tail -n 500 ${API_LOG} 2>/dev/null || true`).split("\n")) {
      try {
        const j = JSON.parse(line);
        if (j.msg === "Contact email sent" && j.time > sinceMs)
          events.push(j);
      } catch {}
    }
  } catch {}
  return events;
}

async function dailyReport() {
  const lines = ["📋 Laporan harian MyPortofolio"];
  lines.push(await cmdStatus());
  try {
    const log = sh(`tail -n 5000 ${API_LOG} 2>/dev/null || true`);
    const since = Date.now() - 86400000;
    let req = 0, err = 0;
    for (const line of log.split("\n")) {
      try {
        const j = JSON.parse(line);
        if (j.time < since) continue;
        if (j.msg === "request completed") { req++; if (j.res?.statusCode >= 500) err++; }
      } catch {}
    }
    lines.push(`Request 24 jam (dari log): ${req}, error 5xx: ${err}`);
  } catch {}
  lines.push(cmdTeneo("status").split("\n")[0]);
  if (BOT_ENV.SMOL_API_KEY) lines.push(await cmdCredit());
  return lines.join("\n");
}

export const COMMANDS = {
  "/status": () => cmdStatus(),
  "/health": () => cmdHealth(),
  "/restart": () => cmdRestart(),
  "/logs": (a, bot, chatId) => cmdLogs(a, bot, chatId),
  "/update": () => cmdUpdate(),
  "/teneo": (a) => cmdTeneo(a),
  "/deploy": (a, bot, chatId) => cmdDeploy(a, (t) => bot.send(chatId, t), bot, chatId),
  "/credit": () => cmdCredit(),
  "/backup": (a, bot, chatId) => cmdBackup(bot, chatId),
  "/domain": () => cmdDomain(),
  "/machine": (a) => cmdMachine(a),
  "/help": () => HELP,
  "/start": () => "Halo! Bot pengendali API MyPortofolio.\n" + HELP,
};

export function parseCommand(text) {
  const parts = (text || "").trim().split(/\s+/, 2);
  if (!parts[0]) return [null, ""];
  const rest = (text || "").trim().slice(parts[0].length).trim();
  return [parts[0].split("@")[0].toLowerCase(), rest];
}

class Bot {
  constructor(token, allowedId) {
    this.token = token;
    this.allowedId = allowedId; // number | null (pairing)
    this.offset = 0;
  }
  async api(method, payload, timeoutMs = 40000) {
    const r = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.json();
  }
  async send(chatId, text) {
    try {
      await this.api("sendMessage", { chat_id: chatId, text: String(text).slice(0, 4000) }, 15000);
    } catch (e) {
      console.log(`sendMessage gagal: ${e.name}`);
    }
  }
  async sendDocument(chatId, buffer, filename, caption) {
    try {
      if (docTooLarge(buffer.length)) {
        await this.send(chatId, `File ${filename} (${fmtSize(buffer.length)}) melebihi batas dokumen Telegram 50 MB, tidak diunggah.`);
        return false;
      }
      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (caption) form.append("caption", String(caption).slice(0, 1024));
      form.append("document", new Blob([buffer]), filename);
      const r = await fetch(`https://api.telegram.org/bot${this.token}/sendDocument`, {
        method: "POST", body: form, signal: AbortSignal.timeout(120000),
      });
      const j = await r.json().catch(() => null);
      if (!j?.ok) console.log(`sendDocument gagal: HTTP ${r.status} ${j?.description || ""}`.slice(0, 200));
      return Boolean(j?.ok);
    } catch (e) {
      console.log(`sendDocument gagal: ${e.name}`);
      return false;
    }
  }
  notify(text) {
    if (this.allowedId) return this.send(this.allowedId, text);
  }
  async handle(msg) {
    const chatId = msg.chat?.id;
    const userId = msg.from?.id;
    const [cmd, arg] = parseCommand(msg.text || "");
    if (!cmd) return;
    if (this.allowedId === null) {
      await this.send(chatId,
        `Mode pairing. User ID Telegram kamu: ${userId}\n` +
        "Isi TELEGRAM_ALLOWED_USER_ID di .env bot dengan angka itu, " +
        "lalu restart bot. Perintah lain ditolak sampai itu diisi.");
      return;
    }
    if (userId !== this.allowedId) return; // diam untuk orang lain
    const handler = COMMANDS[cmd];
    if (!handler) return this.send(chatId, "Perintah tidak dikenal.\n" + HELP);
    try {
      await this.send(chatId, await handler(arg, this, chatId));
    } catch (e) {
      await this.send(chatId, `Error menjalankan ${cmd}: ${e.name}`);
    }
  }
  async watchdog() {
    let fails = 0, down = false;
    for (;;) {
      await sleep(60000);
      if (await healthOk()) {
        if (down) await this.notify("✅ API pulih, healthz OK lagi.");
        fails = 0; down = false;
        continue;
      }
      if (++fails >= 3 && !down) {
        down = true;
        const action = reviveApi();
        await this.notify(`⚠️ API tidak sehat 3x berturut-turut. Tindakan: ${action}.`);
        fails = 0;
      }
    }
  }

  async scheduler() {
    const st = loadState();
    if (!st.lastContactTime) { st.lastContactTime = Date.now(); saveState(st); }
    for (;;) {
      await sleep(60000);
      try {
        const now = new Date();
        const wib = new Date(now.getTime() + 7 * 3600000);
        const hhmm = wib.toISOString().slice(11, 16);
        const today = wib.toISOString().slice(0, 10);
        // notifikasi kontak baru tiap menit (poll log)
        const events = contactEventsSince(st.lastContactTime);
        for (const ev of events) {
          await this.notify(`📩 Pesan kontak baru di flutce.app\nDari: ${ev.from || "?"}\nSubjek: ${ev.subject || "-"}\nIsi lengkapnya ada di email kamu (form kontak hanya mengirim email, tidak disimpan di database).`);
          st.lastContactTime = Math.max(st.lastContactTime, ev.time);
        }
        if (events.length) saveState(st);
        if (hhmm === "07:00" && st.lastDaily !== today) {
          st.lastDaily = today; saveState(st);
          await this.notify(await dailyReport());
          if (BOT_ENV.SMOL_API_KEY) {
            const c = await cmdCredit();
            const m = c.match(/"(?:balance|credit|credits|remaining)"\s*:\s*([0-9.]+)/i);
            if (m && Number(m[1]) < 10) await this.notify(`⚠️ Kredit smol rendah: ${m[1]}. Segera top up.`);
          }
        }
        if (wib.getUTCDay() === 1 && hhmm === "07:05" && st.lastWeekly !== today) {
          st.lastWeekly = today; saveState(st);
          await this.notify("🗄️ Backup mingguan: " + await cmdBackup(this, this.allowedId).catch((e) => "gagal: " + e.message));
          const dom = await cmdDomain();
          await this.notify("🌐 Cek domain mingguan:\n" + dom);
          const dm = dom.match(/\((\d+) hari\)/g);
          if (dm && dm.some((x) => parseInt(x.slice(1)) < 30))
            await this.notify("⚠️ Ada sertifikat/domain yang kedaluwarsa < 30 hari, cek /domain.");
        }
      } catch (e) { console.log(`scheduler error: ${e.name}`); }
    }
  }
  async run() {
    this.watchdog();
    this.scheduler();
    console.log(this.allowedId === null ? "bot jalan (pairing mode)" : "bot jalan");
    for (;;) {
      try {
        const resp = await this.api("getUpdates", { offset: this.offset, timeout: 30 });
        for (const upd of resp.result || []) {
          this.offset = upd.update_id + 1;
          if (upd.message) await this.handle(upd.message);
        }
      } catch (e) {
        console.log(`polling error: ${e.name}`);
        await sleep(5000);
      }
    }
  }
}

function selftest() {
  const assert = (c, m) => { if (!c) throw new Error("selftest gagal: " + m); };
  assert(JSON.stringify(parseCommand("/logs 50")) === '["/logs","50"]', "parse logs");
  assert(parseCommand("/status@MyBot")[0] === "/status", "parse mention");
  assert(parseCommand("")[0] === null, "parse kosong");
  const r = redact("uri mongodb+srv://u:p@host/db token=abc123 re_1234567890abcdef");
  assert(!r.includes("u:p") && !r.includes("abc123") && !r.includes("re_123"), "redact");
  assert("/teneo" in COMMANDS && "/deploy" in COMMANDS && "/backup" in COMMANDS && "/credit" in COMMANDS && "/domain" in COMMANDS && "/machine" in COMMANDS, "allowlist");
  assert(contactEventsSince(0).length >= 0, "contact poll");
  assert(!docTooLarge(1024) && docTooLarge(MAX_DOC_BYTES + 1), "batas dokumen 50MB");
  assert(backupCaption("2026-01-01", 5, 14, 4096).includes("5 collection, 14 dokumen"), "caption backup");
  assert(fmtSize(2048) === "2.0 KB" && fmtSize(2 * 1024 * 1024) === "2.00 MB", "fmtSize");
  console.log("selftest OK");
}

if (process.argv.includes("--selftest")) {
  selftest();
} else if (process.argv.includes("--backup-send")) {
  // Uji sekali jalan: buat backup dan unggah dokumennya ke user yang diizinkan.
  const env = loadEnv();
  const allowed = /^\d+$/.test(env.TELEGRAM_ALLOWED_USER_ID || "")
    ? Number(env.TELEGRAM_ALLOWED_USER_ID) : null;
  if (!env.TELEGRAM_BOT_TOKEN || !allowed) {
    console.log("--backup-send butuh TELEGRAM_BOT_TOKEN dan TELEGRAM_ALLOWED_USER_ID di .env");
    process.exit(1);
  }
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, allowed);
  cmdBackup(bot, allowed)
    .then((t) => { console.log(t); })
    .catch((e) => { console.log("backup-send gagal: " + e.message); process.exit(1); });
} else {
  const env = loadEnv();
  if (!env.TELEGRAM_BOT_TOKEN) {
    console.log("TELEGRAM_BOT_TOKEN belum diisi di .env, bot tidak jalan.");
    process.exit(1);
  }
  const allowed = /^\d+$/.test(env.TELEGRAM_ALLOWED_USER_ID || "")
    ? Number(env.TELEGRAM_ALLOWED_USER_ID) : null;
  new Bot(env.TELEGRAM_BOT_TOKEN, allowed).run();
}
