const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1000, 3000];

function logPath() {
  const base = process.env.LOCALAPPDATA || process.env.TEMP || process.cwd();
  return path.join(base, "Codex LED Widget", "quota-errors.log");
}

function writeDiagnostic(error) {
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${error.stack || error.message || error}\n`);
  } catch {
    // Diagnostics must never make a quota refresh fail differently.
  }
}

function resolveCodexPath() {
  const override = process.env.CODEX_CLI_PATH;
  if (override && fs.statSync(override, { throwIfNoEntry: false })?.isFile()) return override;
  if (!process.env.LOCALAPPDATA) return "codex";

  const bin = path.join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
  const direct = path.join(bin, "codex.exe");
  if (fs.statSync(direct, { throwIfNoEntry: false })?.isFile()) return direct;

  // Desktop updates can leave more than one version directory under bin.
  try {
    let newest;
    for (const entry of fs.readdirSync(bin, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(bin, entry.name, "codex.exe");
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && (!newest || stat.mtimeMs > newest.time)) {
        newest = { file, time: stat.mtimeMs };
      }
    }
    if (newest) return newest.file;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  return "codex"; // Standalone CLI on PATH.
}

let server;
let inFlight;
const shutdown = new AbortController();

function getQuota() {
  // Window, tray and timer refreshes share the entire request, including retries.
  if (!inFlight) {
    inFlight = refreshQuota().finally(() => { inFlight = undefined; });
  }
  return inFlight;
}

function shutdownQuota() {
  shutdown.abort();
  server?.close();
}

async function refreshQuota() {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    shutdown.signal.throwIfAborted();
    try {
      if (!server || server.closed) {
        server = createServer();
        await server.initialize();
      }
      const response = await server.request("account/rateLimits/read");
      return readSnapshot(response);
    } catch (error) {
      if (shutdown.signal.aborted) throw error;
      writeDiagnostic(error);
      if (attempt === MAX_ATTEMPTS - 1) throw error;
      await delay(RETRY_DELAYS_MS[attempt], undefined, { signal: shutdown.signal });
    }
  }
}

function readSnapshot(response) {
  const snapshot =
    response.rateLimitsByLimitId?.codex ||
    response.rateLimits ||
    firstSnapshot(response.rateLimitsByLimitId);

  if (!snapshot) {
    throw new Error("Codex did not return a rate-limit snapshot.");
  }

  return normalizeSnapshot(snapshot);
}

function firstSnapshot(map) {
  if (!map || typeof map !== "object") return null;
  const firstKey = Object.keys(map)[0];
  return firstKey ? map[firstKey] : null;
}

function normalizeSnapshot(snapshot) {
  const primary = normalizeWindow(snapshot.primary);
  const secondary = normalizeWindow(snapshot.secondary);
  const activeWindow = primary || secondary;

  return {
    limitId: snapshot.limitId || "codex",
    limitName: snapshot.limitName || "Codex",
    planType: snapshot.planType || "unknown",
    reachedType: snapshot.rateLimitReachedType || null,
    credits: snapshot.credits || null,
    primary,
    secondary,
    remainingPercent: activeWindow ? activeWindow.remainingPercent : null,
    usedPercent: activeWindow ? activeWindow.usedPercent : null,
    resetsAt: activeWindow ? activeWindow.resetsAt : null,
    fetchedAt: new Date().toISOString()
  };
}

function normalizeWindow(window) {
  if (window?.usedPercent == null || !Number.isFinite(Number(window.usedPercent))) return null;
  const usedPercent = clampPercent(Number(window.usedPercent));
  return {
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    windowDurationMins: window.windowDurationMins ?? null,
    resetsAt: window.resetsAt ? new Date(window.resetsAt * 1000).toISOString() : null
  };
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function createServer() {
  const child = spawn(resolveCodexPath(), ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let closed = false;
  let nextId = 1;
  let pending;

  function close(reason = new Error("Codex app-server stopped")) {
    if (closed) return;
    closed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
      pending = undefined;
    }
    lines.close();
    if (child.pid && child.exitCode === null && !child.killed) child.kill();
  }

  child.on("error", close);
  child.once("exit", (code, signal) => close(new Error(`Codex app-server exited (${signal ?? code})`)));
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", close);
  // Background model refresh messages are unrelated to the quota RPC.
  child.stderr.resume();
  lines.on("error", close);
  lines.once("close", () => close(new Error("Codex app-server output closed")));
  lines.on("line", line => {
    if (!pending) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.id !== pending.id || message.method) return;
    const current = pending;
    pending = undefined;
    clearTimeout(current.timer);
    if (message.error) {
      current.reject(new Error(message.error.message || "Codex request failed"));
    } else {
      current.resolve(message.result);
    }
  });

  function write(payload) {
    try {
      child.stdin.write(JSON.stringify(payload) + "\n", error => {
        if (error) close(error);
      });
    } catch (error) {
      close(error);
    }
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error("Codex app-server disconnected"));
      const id = nextId++;
      const timer = setTimeout(() => {
        close(new Error(`Codex request timed out: ${method}`));
      }, REQUEST_TIMEOUT_MS);
      pending = { id, timer, resolve, reject };
      write({ id, method, params });
    });
  }

  async function initialize() {
    try {
      await request("initialize", {
        clientInfo: {
          name: "codex-led-widget",
          title: "Codex LED Widget",
          version: require("../../package.json").version
        },
        capabilities: null
      });
      if (!closed) write({ method: "initialized", params: {} });
    } catch (error) {
      close(error);
      throw error;
    }
  }

  return { initialize, request, close, get closed() { return closed; } };
}

module.exports = { getQuota, normalizeSnapshot, shutdownQuota };
