const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [500, 1500];

function writeDiagnostic(error) {
  try {
    const base = process.env.LOCALAPPDATA || process.env.TEMP || process.cwd();
    const file = path.join(base, "Codex LED Widget", "quota-errors.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${error.stack || error.message || error}\n`);
  } catch {
    // Diagnostics must not change refresh behavior.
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

async function getQuota() {
  let response;
  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      response = await requestRateLimits();
      break;
    } catch (error) {
      lastError = error;
      writeDiagnostic(error);
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt] || 1500));
      }
    }
  }
  if (!response) throw new Error(`Quota refresh failed after ${MAX_ATTEMPTS} attempts: ${lastError?.message || "unknown error"}`);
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

function requestRateLimits() {
  const codexPath = resolveCodexPath();
  const child = spawn(codexPath, ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  let buffer = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map();

  const cleanup = () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
    }
    pending.clear();
    if (!child.killed) child.kill();
  };

  const send = (method, params) => {
    const id = nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };
    child.stdin.write(`${JSON.stringify(payload)}\n`);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex request timed out: ${method}`));
      }, DEFAULT_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
    });
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      handleMessage(line, pending);
    }
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  return new Promise((resolve, reject) => {
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });

    child.once("exit", (code) => {
      if (pending.size > 0) {
        cleanup();
        reject(new Error(stderr || `Codex app-server exited with code ${code}`));
      }
    });

    (async () => {
      try {
        await send("initialize", {
          clientInfo: {
            name: "codex-led-widget",
            title: "Codex LED Widget",
            version: require("../../package.json").version
          },
          capabilities: null
        });
        // The app-server protocol requires this notification before requests.
        child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
        const result = await send("account/rateLimits/read");
        cleanup();
        resolve(result);
      } catch (error) {
        cleanup();
        reject(new Error(error.message || stderr.trim() || "Codex app-server request failed"));
      }
    })();
  });
}

function handleMessage(line, pending) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(message, "id")) return;
  const request = pending.get(message.id);
  if (!request) return;

  clearTimeout(request.timer);
  pending.delete(message.id);

  if (message.error) {
    request.reject(new Error(message.error.message || JSON.stringify(message.error)));
  } else {
    request.resolve(message.result);
  }
}

module.exports = { getQuota, normalizeSnapshot };
