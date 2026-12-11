const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const login = require("ws3-fca");

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, "uploads");
const CONFIG_PATH = path.join(__dirname, "config.json");
const APPSTATE_PATH = path.join(__dirname, "appstate.json");

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const upload = multer({ dest: UPLOAD_DIR });

app.use(express.json({ limit: "5mb" }));
app.use(express.static(__dirname));

let state = {
  threadId: "3779662075668749",
  lockedName: "",
  nameLockEnabled: true,
  dpLockEnabled: true,
  lockedDpPath: ""
};

if (fs.existsSync(CONFIG_PATH)) {
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")) };
  } catch (e) {
    console.error("Failed to read config.json:", e.message);
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(state, null, 2));
}

let fbApi = null;

function initFacebookLogin(appStateData) {
  login({ appState: appStateData }, (err, api) => {
    if (err) {
      console.error("Facebook login failed:", err);
      return;
    }
    fbApi = api;
    console.log("Facebook session active.");

    api.listenMqtt((mqttErr, event) => {
      if (mqttErr || !event) return;
      const eventThreadId =
        event.threadID ||
        event.logMessageData?.threadID ||
        event.logMessageData?.threadId;

      if (!state.threadId || String(eventThreadId) !== String(state.threadId)) {
        return;
      }

      if (event.type === "event" && event.logMessageType) {
        const logType = String(event.logMessageType);

        if (
          state.nameLockEnabled &&
          state.lockedName &&
          (logType.includes("name") || logType.includes("title"))
        ) {
          api.setTitle(state.lockedName, state.threadId, (setErr) => {
            if (setErr) console.error("Name reset error:", setErr);
            else console.log("Reset group name to:", state.lockedName);
          });
        }

        if (
          state.dpLockEnabled &&
          state.lockedDpPath &&
          fs.existsSync(state.lockedDpPath) &&
          (logType.includes("image") || logType.includes("photo") || logType.includes("icon"))
        ) {
          api.changeGroupImage(
            fs.createReadStream(state.lockedDpPath),
            state.threadId,
            (dpErr) => {
              if (dpErr) console.error("DP reset error:", dpErr);
              else console.log("Reset group DP.");
            }
          );
        }
      }
    });
  });
}

if (fs.existsSync(APPSTATE_PATH)) {
  try {
    const parsedAppState = JSON.parse(fs.readFileSync(APPSTATE_PATH, "utf-8"));
    initFacebookLogin(parsedAppState);
  } catch (e) {
    console.error("Invalid appstate.json:", e.message);
  }
}

app.post("/api/configure", upload.single("dpImage"), (req, res) => {
  try {
    if (req.body.appState) {
      const parsed = JSON.parse(req.body.appState);
      fs.writeFileSync(APPSTATE_PATH, JSON.stringify(parsed, null, 2));
      initFacebookLogin(parsed);
    }

    if (typeof req.body.threadId === "string" && req.body.threadId.trim()) {
      state.threadId = req.body.threadId.trim();
    }
    if (typeof req.body.lockedName === "string") {
      state.lockedName = req.body.lockedName;
    }
    if (req.body.nameLockEnabled !== undefined) {
      state.nameLockEnabled = String(req.body.nameLockEnabled) === "true";
    }
    if (req.body.dpLockEnabled !== undefined) {
      state.dpLockEnabled = String(req.body.dpLockEnabled) === "true";
    }
    if (req.file) {
      state.lockedDpPath = req.file.path;
      if (fbApi && state.threadId) {
        fbApi.changeGroupImage(
          fs.createReadStream(state.lockedDpPath),
          state.threadId,
          (err) => {
            if (err) console.error("Initial DP set error:", err);
          }
        );
      }
    }

    saveConfig();

    if (fbApi && state.threadId && state.nameLockEnabled && state.lockedName) {
      fbApi.setTitle(state.lockedName, state.threadId, (err) => {
        if (err) console.error("Initial title set error:", err);
      });
    }

    res.json({ ok: true, config: { ...state, lockedDpPath: Boolean(state.lockedDpPath) } });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/api/status", (req, res) => {
  res.json({
    ok: true,
    connected: Boolean(fbApi),
    config: { ...state, lockedDpPath: Boolean(state.lockedDpPath) }
  });
});

app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
