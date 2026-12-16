#!/usr/bin/env node
// Bot Telegram pengendali api-server MyPortofolio di smol machine.
// Node stdlib only (fetch bawaan). Long polling. Perintah allowlist,
// tanpa eksekusi shell bebas. Config: .env di direktori yang sama
// (TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID).
import { execSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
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
  "/logs [n] - n baris terakhir log API (default 30, maks 100)",
  "/update - cek commit terpasang vs origin/main (read-only)",
  "/teneo status|start|stop|logs - kontrol Teneo Beacon",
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

function cmdLogs(arg) {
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

export const COMMANDS = {
  "/status": () => cmdStatus(),
  "/health": () => cmdHealth(),
  "/restart": () => cmdRestart(),
  "/logs": (a) => cmdLogs(a),
  "/update": () => cmdUpdate(),
  "/teneo": (a) => cmdTeneo(a),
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
      await this.send(chatId, await handler(arg));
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
  async run() {
    this.watchdog();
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
  assert("/teneo" in COMMANDS && "/restart" in COMMANDS && !("/deploy" in COMMANDS), "allowlist");
  console.log("selftest OK");
}

if (process.argv.includes("--selftest")) {
  selftest();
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
