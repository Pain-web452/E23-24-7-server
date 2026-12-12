const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const login = require("ws3-fca");

process.on("uncaughtException", (e) => console.error("[UNCAUGHT]", e));
process.on("unhandledRejection", (e) => console.error("[UNHANDLED]", e));

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const UPLOAD_DIR = path.join(__dirname, "uploads");
const SESSIONS_PATH = path.join(DATA_DIR, "sessions.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR });

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static(__dirname));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const sessions = new Map();

function createEmptySession(sessionId) {
  return {
    sessionId,
    cfg: {
      uid: "",
      gcName: "",
      dpFile: "",
      lockName: true,
      lockDp: true
    },
    appState: null,
    status: {
      loggedIn: false,
      lastMsg: "Ready",
      lastErr: null
    },
    apiRef: null,
    botUserId: null,
    stopMqtt: null,
    pollTimer: null,
    nameDebounce: null,
    dpDebounce: null,
    lastRevertAt: { name: 0, dp: 0 }
  };
}

function saveSessionsToDisk() {
  const plain = {};
  for (const [id, s] of sessions.entries()) {
    plain[id] = {
      cfg: s.cfg,
      appState: s.appState
    };
  }
  fs.writeFileSync(SESSIONS_PATH, JSON.stringify(plain, null, 2));
}

function getDpPath(s) {
  if (!s.cfg.dpFile) return null;
  const full = path.join(UPLOAD_DIR, s.cfg.dpFile);
  return fs.existsSync(full) ? full : null;
}

function getBotId(api, appStateArr) {
  if (api && typeof api.getCurrentUserID === "function") {
    const id = api.getCurrentUserID();
    if (id) return String(id).trim();
  }
  const cUser = Array.isArray(appStateArr)
    ? appStateArr.find((item) => item && (item.key === "c_user" || item.name === "c_user"))
    : null;
  return cUser?.value ? String(cUser.value).trim() : null;
}

function isSelfEvent(s, event) {
  const author =
    event?.author ||
    event?.senderID ||
    event?.userID ||
    event?.logMessageData?.author;
  if (s.botUserId && author && String(author).trim() === String(s.botUserId).trim()) {
    return true;
  }
  return false;
}

function applyNameLock(s, source = "lock") {
  return new Promise((resolve) => {
    if (!s.apiRef || !s.cfg.lockName || !s.cfg.uid || !s.cfg.gcName) {
      return resolve({ ok: false, err: "Missing login, UID, or GC name" });
    }
    s.lastRevertAt.name = Date.now();
    s.apiRef.setTitle(String(s.cfg.gcName), String(s.cfg.uid).trim(), (err) => {
      if (err) {
        const msg = typeof err === "string" ? err : (err.message || JSON.stringify(err));
        s.status.lastErr = `Name lock failed (${source}): ${msg}`;
        resolve({ ok: false, err: s.status.lastErr });
      } else {
        s.status.lastErr = null;
        s.status.lastMsg = `GC name locked (${source})`;
        resolve({ ok: true });
      }
    });
  });
}

function applyDpLock(s, source = "lock") {
  return new Promise((resolve) => {
    const dpPath = getDpPath(s);
    if (!s.apiRef || !s.cfg.lockDp || !s.cfg.uid || !dpPath) {
      return resolve({ ok: false, err: "Missing login, UID, or DP image" });
    }
    s.lastRevertAt.dp = Date.now();
    s.apiRef.changeGroupImage(fs.createReadStream(dpPath), String(s.cfg.uid).trim(), (err) => {
      if (err) {
        const msg = typeof err === "string" ? err : (err.message || JSON.stringify(err));
        s.status.lastErr = `DP lock failed (${source}): ${msg}`;
        resolve({ ok: false, err: s.status.lastErr });
      } else {
        s.status.lastErr = null;
        s.status.lastMsg = `GC DP locked (${source})`;
        resolve({ ok: true });
      }
    });
  });
}

function cleanupSessionListeners(s) {
  if (typeof s.stopMqtt === "function") {
    try { s.stopMqtt(); } catch (_) {}
    s.stopMqtt = null;
  }
  if (s.pollTimer) {
    clearInterval(s.pollTimer);
    s.pollTimer = null;
  }
  if (s.nameDebounce) {
    clearTimeout(s.nameDebounce);
    s.nameDebounce = null;
  }
  if (s.dpDebounce) {
    clearTimeout(s.dpDebounce);
    s.dpDebounce = null;
  }
}

function startSession(s, appStateArr) {
  cleanupSessionListeners(s);
  s.status.loggedIn = false;
  s.botUserId = getBotId({}, appStateArr);

  login({ appState: appStateArr }, (err, api) => {
    if (err || !api) {
      s.status.loggedIn = false;
      const msg = typeof err === "string" ? err : (err?.message || JSON.stringify(err));
      s.status.lastErr = `Login failed: ${msg}`;
      return;
    }

    s.apiRef = api;
    s.botUserId = getBotId(api, appStateArr) || s.botUserId;
    s.status.loggedIn = true;
    s.status.lastErr = null;
    s.status.lastMsg = "Logged in & lock active";

    if (s.cfg.lockName && s.cfg.gcName && s.cfg.uid) applyNameLock(s, "login");
    if (s.cfg.lockDp && s.cfg.uid && getDpPath(s)) {
      setTimeout(() => applyDpLock(s, "login"), 1200);
    }

    s.stopMqtt = api.listenMqtt((mqttErr, event) => {
      if (mqttErr || !event || !s.cfg.uid) return;
      const tid = event.threadID || event.logMessageData?.threadID || event.logMessageData?.threadId;
      if (!tid || String(tid).trim() !== String(s.cfg.uid).trim()) return;

      // Apni khud ki ID ka event ignore karein
      if (isSelfEvent(s, event)) return;

      const t = String(event.logMessageType || event.type || "").toLowerCase();

      if (s.cfg.lockName && s.cfg.gcName && (t.includes("name") || t.includes("title"))) {
        const newTitle = event.logMessageData?.name || event.threadName;
        if (newTitle && String(newTitle) === String(s.cfg.gcName)) return;
        if (Date.now() - s.lastRevertAt.name < 2500) return;

        if (s.nameDebounce) clearTimeout(s.nameDebounce);
        s.nameDebounce = setTimeout(() => {
          applyNameLock(s, "mqtt-reset");
        }, 900);
      }

      if (s.cfg.lockDp && getDpPath(s) && (t.includes("image") || t.includes("photo") || t.includes("icon"))) {
        if (Date.now() - s.lastRevertAt.dp < 3000) return;

        if (s.dpDebounce) clearTimeout(s.dpDebounce);
        s.dpDebounce = setTimeout(() => {
          applyDpLock(s, "mqtt-reset");
        }, 1200);
      }
    });

    s.pollTimer = setInterval(() => {
      if (!s.apiRef || !s.cfg.uid || !s.cfg.lockName || !s.cfg.gcName) return;
      if (Date.now() - s.lastRevertAt.name < 5000) return;
      if (typeof s.apiRef.getThreadInfo === "function") {
        s.apiRef.getThreadInfo(String(s.cfg.uid).trim(), (gErr, info) => {
          if (gErr || !info) return;
          const cur = info.name || info.threadName || "";
          if (cur && cur !== s.cfg.gcName && Date.now() - s.lastRevertAt.name >= 5000) {
            applyNameLock(s, "poll-reset");
          }
        });
      }
    }, 15000);
  });
}

function getOrCreateSession(req) {
  const rawId =
    req.headers["x-session-id"] ||
    req.query?.sessionId ||
    req.body?.sessionId;
  const sessionId =
    typeof rawId === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(rawId.trim())
      ? rawId.trim()
      : crypto.randomBytes(16).toString("hex");

  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, createEmptySession(sessionId));
  }
  return sessions.get(sessionId);
}

if (fs.existsSync(SESSIONS_PATH)) {
  try {
    const saved = JSON.parse(fs.readFileSync(SESSIONS_PATH, "utf-8"));
    for (const [id, data] of Object.entries(saved || {})) {
      const s = createEmptySession(id);
      if (data?.cfg) s.cfg = { ...s.cfg, ...data.cfg };
      if (Array.isArray(data?.appState) && data.appState.length > 0) {
        s.appState = data.appState;
      }
      sessions.set(id, s);
      if (s.appState) startSession(s, s.appState);
    }
  } catch (e) {
    console.error("[SESSIONS LOAD ERR]", e.message);
  }
}

app.get("/api/status", (req, res) => {
  const s = getOrCreateSession(req);
  res.json({
    ok: true,
    sessionId: s.sessionId,
    status: s.status,
    cfg: {
      hasUid: Boolean(s.cfg.uid),
      hasGcName: Boolean(s.cfg.gcName),
      lockName: s.cfg.lockName,
      lockDp: s.cfg.lockDp,
      hasDp: Boolean(getDpPath(s))
    }
  });
});

app.post("/api/lock", upload.single("dp"), async (req, res) => {
  const s = getOrCreateSession(req);
  try {
    let parsedAppState = null;
    if (typeof req.body.appstate === "string" && req.body.appstate.trim()) {
      parsedAppState = JSON.parse(req.body.appstate.trim());
      if (!Array.isArray(parsedAppState) || parsedAppState.length === 0) {
        return res.status(400).json({ ok: false, error: "AppState JSON must be a non-empty array." });
      }
      s.appState = parsedAppState;
    }

    if (typeof req.body.uid === "string" && req.body.uid.trim()) {
      s.cfg.uid = req.body.uid.trim();
    }
    if (typeof req.body.gcName === "string" && req.body.gcName.trim()) {
      s.cfg.gcName = req.body.gcName;
    }
    if (req.body.lockName !== undefined) s.cfg.lockName = String(req.body.lockName) === "true";
    if (req.body.lockDp !== undefined) s.cfg.lockDp = String(req.body.lockDp) === "true";
    if (req.file) s.cfg.dpFile = req.file.filename;

    saveSessionsToDisk();

    if (parsedAppState) {
      startSession(s, parsedAppState);
      return res.json({
        ok: true,
        sessionId: s.sessionId,
        msg: "Session & GC lock saved. Logging in..."
      });
    }

    if (s.cfg.lockName && s.cfg.gcName && s.cfg.uid) await applyNameLock(s, "panel");
    if (s.cfg.lockDp && s.cfg.uid && getDpPath(s)) await applyDpLock(s, "panel");

    res.json({
      ok: true,
      sessionId: s.sessionId,
      msg: s.status.lastErr ? s.status.lastErr : s.status.lastMsg,
      status: s.status
    });
  } catch (err) {
    s.status.lastErr = err.message;
    res.status(400).json({ ok: false, sessionId: s.sessionId, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log("Multi-user panel running on port", PORT);
});
