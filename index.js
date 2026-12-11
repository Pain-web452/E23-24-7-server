const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const login = require("ws3-fca");

process.on("uncaughtException", (e) => console.error("[UNCAUGHT]", e));
process.on("unhandledRejection", (e) => console.error("[UNHANDLED]", e));

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const UPLOAD_DIR = path.join(__dirname, "uploads");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const APPSTATE_PATH = path.join(__dirname, "appstate.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR });

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static(__dirname));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

let cfg = {
  uid: "",
  gcName: "",
  dpFile: "",
  lockName: true,
  lockDp: true
};

let statusInfo = {
  loggedIn: false,
  lastMsg: "Ready",
  lastErr: null
};

if (fs.existsSync(CONFIG_PATH)) {
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")) };
  } catch (_) {}
}

function saveCfg() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

let apiRef = null;
let stopMqtt = null;
let pollTimer = null;

function getDpPath() {
  if (!cfg.dpFile) return null;
  const full = path.join(UPLOAD_DIR, cfg.dpFile);
  return fs.existsSync(full) ? full : null;
}

function applyNameLock(source = "lock") {
  return new Promise((resolve) => {
    if (!apiRef || !cfg.lockName || !cfg.uid || !cfg.gcName) {
      return resolve({ ok: false, err: "Missing login, UID, or GC name" });
    }
    apiRef.setTitle(String(cfg.gcName), String(cfg.uid).trim(), (err) => {
      if (err) {
        const msg = typeof err === "string" ? err : (err.message || JSON.stringify(err));
        statusInfo.lastErr = `Name lock failed (${source}): ${msg}`;
        resolve({ ok: false, err: statusInfo.lastErr });
      } else {
        statusInfo.lastErr = null;
        statusInfo.lastMsg = `GC name locked: "${cfg.gcName}" (${source})`;
        resolve({ ok: true });
      }
    });
  });
}

function applyDpLock(source = "lock") {
  return new Promise((resolve) => {
    const dpPath = getDpPath();
    if (!apiRef || !cfg.lockDp || !cfg.uid || !dpPath) {
      return resolve({ ok: false, err: "Missing login, UID, or DP image" });
    }
    apiRef.changeGroupImage(fs.createReadStream(dpPath), String(cfg.uid).trim(), (err) => {
      if (err) {
        const msg = typeof err === "string" ? err : (err.message || JSON.stringify(err));
        statusInfo.lastErr = `DP lock failed (${source}): ${msg}`;
        resolve({ ok: false, err: statusInfo.lastErr });
      } else {
        statusInfo.lastErr = null;
        statusInfo.lastMsg = `GC DP locked (${source})`;
        resolve({ ok: true });
      }
    });
  });
}

function startSession(appStateArr) {
  statusInfo.loggedIn = false;
  if (typeof stopMqtt === "function") {
    try { stopMqtt(); } catch (_) {}
    stopMqtt = null;
  }

  login({ appState: appStateArr }, (err, api) => {
    if (err || !api) {
      statusInfo.loggedIn = false;
      const msg = typeof err === "string" ? err : (err?.message || JSON.stringify(err));
      statusInfo.lastErr = `Login failed: ${msg}`;
      return;
    }

    apiRef = api;
    statusInfo.loggedIn = true;
    statusInfo.lastErr = null;
    statusInfo.lastMsg = "Logged in & lock active";

    if (cfg.lockName && cfg.gcName && cfg.uid) applyNameLock("login");
    if (cfg.lockDp && cfg.uid && getDpPath()) applyDpLock("login");

    stopMqtt = api.listenMqtt((mqttErr, event) => {
      if (mqttErr || !event || !cfg.uid) return;
      const tid = event.threadID || event.logMessageData?.threadID || event.logMessageData?.threadId;
      if (!tid || String(tid).trim() !== String(cfg.uid).trim()) return;

      const t = String(event.logMessageType || event.type || "").toLowerCase();
      if (cfg.lockName && cfg.gcName && (t.includes("name") || t.includes("title"))) {
        setTimeout(() => applyNameLock("mqtt-reset"), 150);
      }
      if (cfg.lockDp && getDpPath() && (t.includes("image") || t.includes("photo") || t.includes("icon"))) {
        setTimeout(() => applyDpLock("mqtt-reset"), 250);
      }
    });

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!apiRef || !cfg.uid || !cfg.lockName || !cfg.gcName) return;
      if (typeof apiRef.getThreadInfo === "function") {
        apiRef.getThreadInfo(String(cfg.uid).trim(), (gErr, info) => {
          if (gErr || !info) return;
          const cur = info.name || info.threadName || "";
          if (cur && cur !== cfg.gcName) {
            applyNameLock("poll-reset");
          }
        });
      }
    }, 10000);
  });
}

if (fs.existsSync(APPSTATE_PATH)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(APPSTATE_PATH, "utf-8"));
    if (Array.isArray(parsed) && parsed.length > 0) startSession(parsed);
  } catch (e) {
    statusInfo.lastErr = `Invalid appstate.json: ${e.message}`;
  }
}

app.get("/api/status", (_req, res) => {
  res.json({
    ok: true,
    status: statusInfo,
    cfg: {
      uid: cfg.uid,
      gcName: cfg.gcName,
      lockName: cfg.lockName,
      lockDp: cfg.lockDp,
      hasDp: Boolean(getDpPath())
    }
  });
});

app.post("/api/lock", upload.single("dp"), async (req, res) => {
  try {
    let parsedAppState = null;
    if (typeof req.body.appstate === "string" && req.body.appstate.trim()) {
      parsedAppState = JSON.parse(req.body.appstate.trim());
      if (!Array.isArray(parsedAppState) || parsedAppState.length === 0) {
        return res.status(400).json({ ok: false, error: "AppState JSON must be a non-empty array." });
      }
      fs.writeFileSync(APPSTATE_PATH, JSON.stringify(parsedAppState, null, 2));
    }

    if (typeof req.body.uid === "string") cfg.uid = req.body.uid.trim();
    if (typeof req.body.gcName === "string") cfg.gcName = req.body.gcName;
    if (req.body.lockName !== undefined) cfg.lockName = String(req.body.lockName) === "true";
    if (req.body.lockDp !== undefined) cfg.lockDp = String(req.body.lockDp) === "true";
    if (req.file) cfg.dpFile = req.file.filename;

    saveCfg();

    if (parsedAppState) {
      startSession(parsedAppState);
      return res.json({ ok: true, msg: "AppState & GC lock saved. Logging in..." });
    }

    if (cfg.lockName && cfg.gcName && cfg.uid) await applyNameLock("panel");
    if (cfg.lockDp && cfg.uid && getDpPath()) await applyDpLock("panel");

    res.json({
      ok: true,
      msg: statusInfo.lastErr ? statusInfo.lastErr : statusInfo.lastMsg,
      status: statusInfo
    });
  } catch (err) {
    statusInfo.lastErr = err.message;
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log("Panel running on port", PORT);
});
