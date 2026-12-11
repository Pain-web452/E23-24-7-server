# Strong Group Name & DP Locker Panel

## Setup
1. Extract the ZIP.
2. Run `npm install`.
3. Run `npm start` and open `http://localhost:3000`.

## Features
- Web control panel (`public/index.html`) with AppState JSON input, Group UID, Locked Group Name, and Group DP file upload.
- Instant MQTT listener (`listenMqtt`) to revert group title and group DP changes.
- Retry queue with backoff (`maxRetries`, `retryDelayMs`) and periodic polling guard (`pollIntervalMs`).
- Live runtime diagnostics and activity log viewer.
