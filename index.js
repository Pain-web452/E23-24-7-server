/**
 * Strong Group Name + DP Locker Panel (Fast MQTT Reset + Retry Queue + Polling Guard)
 * Based on ws3-fca + Express + Multer
 */

const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const login = require("ws3-fca");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const UPLOAD_DIR = path.join(__dirname, "uploads");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const APPSTATE_FILE = path.join(__dirname, "appstate.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || ".jpg") || ".jpg";
    cb(null, `locked-dp-${Date.now()}${ext}`);
  }
});
const upload = multer({ storage });

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

let config = {
  threadId: "3779662075668749",
  lockedName: "",
  nameLockEnabled: true,
  dpLockEnabled: true,
  lockedDpFile: "",
  pollIntervalMs: 8000,
  retryDelayMs: 1200,
  maxRetries: 4
};

let runtime = {
  loggedIn: false,
  mqttConnected: false,
  lastError: null,
  lastAction: "Initialized",
  logs: []
};

function addLog(level, msg) {
  const entry = {
    time: new Date().toISOString(),
    level,
    msg
  };
  runtime.logs.unshift(entry);
  if (runtime.logs.length > 150) runtime.logs.length = 150;
  if (level === "ERROR") {
    runtime.lastError = msg;
    console.error(`[${entry.time}] [${level}] ${msg}`);
  } else {
    console.log(`[${entry.time}] [${level}] ${msg}`);
  }
}

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      config = { ...config, ...saved };
      config.pollIntervalMs = Math.max(3000, Number(config.pollIntervalMs) || 8000);
      config.retryDelayMs = Math.max(400, Number(config.retryDelayMs) || 1200);
      config.maxRetries = Math.min(10, Math.max(1, Number(config.maxRetries) || 4));
    } catch (e) {
      addLog("ERROR", `Failed to load config.json: ${e.message}`);
    }
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

loadConfig();

let fbApi = null;
let stopMqttListener = null;
let pollTimer = null;
let isEnforcingTitle = false;
let isEnforcingDp = false;

function getDpFullPath() {
  if (!config.lockedDpFile) return null;
  const p = path.isAbsolute(config.lockedDpFile)
    ? config.lockedDpFile
    : path.join(UPLOAD_DIR, config.lockedDpFile);
  return fs.existsSync(p) ? p : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function enforceLockedTitle(reason = "guard") {
  if (!config.nameLockEnabled || !config.lockedName || !config.threadId) return { ok: false, skipped: true };
  if (!fbApi) {
    addLog("ERROR", `Cannot set title (${reason}): FB API not logged in.`);
    return { ok: false, error: "FB API not logged in" };
  }
  if (isEnforcingTitle) return { ok: true, queued: true };

  isEnforcingTitle = true;
  const tid = String(config.threadId).trim();
  const targetName = String(config.lockedName);

  try {
    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      const result = await new Promise((resolve) => {
        try {
          fbApi.setTitle(targetName, tid, (err) => {
            if (err) resolve({ ok: false, err });
            else resolve({ ok: true });
          });
        } catch (callErr) {
          resolve({ ok: false, err: callErr });
        }
      });

      if (result.ok) {
        runtime.lastError = null;
        runtime.lastAction = `Title locked to "${targetName}" (${reason}, try #${attempt})`;
        addLog("INFO", runtime.lastAction);
        return { ok: true, attempt };
      }

      const errText = typeof result.err === "string"
        ? result.err
        : (result.err?.message || JSON.stringify(result.err));
      addLog("ERROR", `setTitle failed (${reason}, try #${attempt}/${config.maxRetries}): ${errText}`);

      if (attempt < config.maxRetries) {
        await sleep(config.retryDelayMs * attempt);
      } else {
        return { ok: false, error: errText };
      }
    }
  } finally {
    isEnforcingTitle = false;
  }
}

async function enforceLockedDp(reason = "guard") {
  if (!config.dpLockEnabled || !config.threadId) return { ok: false, skipped: true };
  const dpPath = getDpFullPath();
  if (!dpPath) {
    return { ok: false, skipped: true, error: "No locked DP image uploaded" };
  }
  if (!fbApi) {
    addLog("ERROR", `Cannot set DP (${reason}): FB API not logged in.`);
    return { ok: false, error: "FB API not logged in" };
  }
  if (isEnforcingDp) return { ok: true, queued: true };

  isEnforcingDp = true;
  const tid = String(config.threadId).trim();

  try {
    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      const result = await new Promise((resolve) => {
        try {
          fbApi.changeGroupImage(fs.createReadStream(dpPath), tid, (err) => {
            if (err) resolve({ ok: false, err });
            else resolve({ ok: true });
          });
        } catch (callErr) {
          resolve({ ok: false, err: callErr });
        }
      });

      if (result.ok) {
        runtime.lastError = null;
        runtime.lastAction = `Group DP locked (${reason}, try #${attempt})`;
        addLog("INFO", runtime.lastAction);
        return { ok: true, attempt };
      }

      const errText = typeof result.err === "string"
        ? result.err
        : (result.err?.message || JSON.stringify(result.err));
      addLog("ERROR", `changeGroupImage failed (${reason}, try #${attempt}/${config.maxRetries}): ${errText}`);

      if (attempt < config.maxRetries) {
        await sleep(config.retryDelayMs * attempt);
      } else {
        return { ok: false, error: errText };
      }
    }
  } finally {
    isEnforcingDp = false;
  }
}

function handleMqttEvent(event) {
  if (!event || !config.threadId) return;

  const eventThreadId =
    event.threadID ||
    event.logMessageData?.threadID ||
    event.logMessageData?.threadId ||
    event.threadId;

  if (!eventThreadId || String(eventThreadId).trim() !== String(config.threadId).trim()) {
    return;
  }

  const logType = String(event.logMessageType || event.type || "").toLowerCase();

  const isTitleEvent =
    logType.includes("thread-name") ||
    logType.includes("thread-title") ||
    logType.includes("name-change") ||
    logType.includes("title-change") ||
    (logType.includes("thread") && (logType.includes("name") || logType.includes("title")));

  const isImageEvent =
    logType.includes("thread-image") ||
    logType.includes("thread-photo") ||
    logType.includes("thread-icon") ||
    logType.includes("image-change") ||
    (logType.includes("thread") && (logType.includes("image") || logType.includes("photo") || logType.includes("icon")));

  if (isTitleEvent && config.nameLockEnabled && config.lockedName) {
    addLog("WARN", `MQTT detected name/title event (${event.logMessageType}). Enforcing lock...`);
    setTimeout(() => enforceLockedTitle("mqtt-instant"), 150);
  }

  if (isImageEvent && config.dpLockEnabled && getDpFullPath()) {
    addLog("WARN", `MQTT detected DP/image event (${event.logMessageType}). Enforcing DP lock...`);
    setTimeout(() => enforceLockedDp("mqtt-instant"), 250);
  }
}

function startPollingLoop() {
  if (pollTimer) clearInterval(pollTimer);

  pollTimer = setInterval(() => {
    if (!fbApi || !config.threadId) return;
    const tid = String(config.threadId).trim();

    if (config.nameLockEnabled && config.lockedName && typeof fbApi.getThreadInfo === "function") {
      fbApi.getThreadInfo(tid, (err, info) => {
        if (err || !info) return;
        const currentName = info.name || info.threadName || "";
        if (currentName && currentName !== config.lockedName) {
          addLog("WARN", `Poll mismatch: found "${currentName}", expected "${config.lockedName}".`);
          enforceLockedTitle("poll-guard");
        }
      });
    }
  }, config.pollIntervalMs);
}

function startLogin(appStateArray) {
  runtime.loggedIn = false;
  runtime.mqttConnected = false;

  if (typeof stopMqttListener === "function") {
    try { stopMqttListener(); } catch (_) {}
    stopMqttListener = null;
  }

  addLog("INFO", "Logging into Facebook via ws3-fca...");

  login({ appState: appStateArray }, (err, api) => {
    if (err || !api) {
      const msg = typeof err === "string" ? err : (err?.message || JSON.stringify(err));
      runtime.loggedIn = false;
      addLog("ERROR", `Login failed: ${msg}`);
      return;
    }

    fbApi = api;
    runtime.loggedIn = true;
    runtime.lastError = null;
    addLog("INFO", "Logged into Facebook successfully.");

    if (config.nameLockEnabled && config.lockedName) {
      enforceLockedTitle("on-login");
    }
    if (config.dpLockEnabled && getDpFullPath()) {
      enforceLockedDp("on-login");
    }

    try {
      stopMqttListener = api.listenMqtt((mqttErr, event) => {
        if (mqttErr) {
          runtime.mqttConnected = false;
          const mMsg = typeof mqttErr === "string" ? mqttErr : (mqttErr?.message || JSON.stringify(mqttErr));
          addLog("ERROR", `MQTT listener error: ${mMsg}`);
          return;
        }
        runtime.mqttConnected = true;
        handleMqttEvent(event);
      });
      runtime.mqttConnected = true;
      addLog("INFO", "MQTT instant event listener active.");
    } catch (e) {
      runtime.mqttConnected = false;
      addLog("ERROR", `Failed to attach listenMqtt: ${e.message}`);
    }

    startPollingLoop();
  });
}

// Boot login if appstate.json exists
if (fs.existsSync(APPSTATE_FILE)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(APPSTATE_FILE, "utf-8"));
    if (Array.isArray(parsed) && parsed.length > 0) {
      startLogin(parsed);
    } else {
      addLog("WARN", "appstate.json is empty or not an array. Paste AppState in the panel.");
    }
  } catch (e) {
    addLog("ERROR", `Invalid appstate.json on startup: ${e.message}`);
  }
} else {
  addLog("WARN", "No appstate.json found yet. Paste AppState JSON in the panel.");
}

// API Routes
app.get("/api/state", (_req, res) => {
  res.json({
    ok: true,
    config: {
      ...config,
      hasLockedDp: Boolean(getDpFullPath()),
      hasAppState: fs.existsSync(APPSTATE_FILE)
    },
    runtime: {
      loggedIn: runtime.loggedIn,
      mqttConnected: runtime.mqttConnected,
      lastError: runtime.lastError,
      lastAction: runtime.lastAction,
      logs: runtime.logs.slice(0, 60)
    }
  });
});

app.post("/api/configure", upload.single("dpImage"), async (req, res) => {
  try {
    let newAppState = null;
    if (typeof req.body.appState === "string" && req.body.appState.trim()) {
      const parsed = JSON.parse(req.body.appState.trim());
      if (!Array.isArray(parsed) || parsed.length === 0) {
        return res.status(400).json({ ok: false, error: "AppState must be a non-empty JSON array." });
      }
      fs.writeFileSync(APPSTATE_FILE, JSON.stringify(parsed, null, 2));
      newAppState = parsed;
      addLog("INFO", `Updated appstate.json (${parsed.length} cookies).`);
    }

    if (typeof req.body.threadId === "string" && req.body.threadId.trim()) {
      config.threadId = req.body.threadId.trim();
    }
    if (typeof req.body.lockedName === "string") {
      config.lockedName = req.body.lockedName;
    }
    if (req.body.nameLockEnabled !== undefined) {
      config.nameLockEnabled = String(req.body.nameLockEnabled) === "true";
    }
    if (req.body.dpLockEnabled !== undefined) {
      config.dpLockEnabled = String(req.body.dpLockEnabled) === "true";
    }
    if (req.body.pollIntervalMs !== undefined) {
      config.pollIntervalMs = Math.max(3000, Number(req.body.pollIntervalMs) || 8000);
    }
    if (req.body.retryDelayMs !== undefined) {
      config.retryDelayMs = Math.max(400, Number(req.body.retryDelayMs) || 1200);
    }
    if (req.body.maxRetries !== undefined) {
      config.maxRetries = Math.min(10, Math.max(1, Number(req.body.maxRetries) || 4));
    }

    const uploadedDp = Boolean(req.file);
    if (req.file) {
      config.lockedDpFile = req.file.filename;
      addLog("INFO", `Saved new locked DP image: ${req.file.filename}`);
    }

    saveConfig();
    startPollingLoop();

    if (newAppState) {
      startLogin(newAppState);
      return res.json({
        ok: true,
        reloggingIn: true,
        message: "Saved configuration and started Facebook login."
      });
    }

    let titleRes = null;
    let dpRes = null;

    if (config.nameLockEnabled && config.lockedName) {
      titleRes = await enforceLockedTitle("panel-save");
    }
    if ((uploadedDp || req.body.forceDpSync === "true") && config.dpLockEnabled) {
      dpRes = await enforceLockedDp("panel-save");
    }

    res.json({
      ok: true,
      titleResult: titleRes,
      dpResult: dpRes,
      runtime: {
        loggedIn: runtime.loggedIn,
        mqttConnected: runtime.mqttConnected,
        lastError: runtime.lastError,
        lastAction: runtime.lastAction
      }
    });
  } catch (err) {
    addLog("ERROR", `Configure error: ${err.message}`);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/force-lock", async (_req, res) => {
  const titleResult = config.nameLockEnabled && config.lockedName
    ? await enforceLockedTitle("manual-force")
    : { skipped: true };
  const dpResult = config.dpLockEnabled && getDpFullPath()
    ? await enforceLockedDp("manual-force")
    : { skipped: true };

  res.json({ ok: true, titleResult, dpResult, lastError: runtime.lastError, lastAction: runtime.lastAction });
});

app.listen(PORT, () => {
  addLog("INFO", `Strong Group Locker Panel running on port ${PORT}`);
});
