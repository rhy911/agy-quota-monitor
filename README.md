# Antigravity Quota Pool Monitor

Self-hosted multi-account quota monitor for **Google Antigravity (`agy`)**:
- **Home Server (`server/` + `web/`):** 1 Docker container (`node:24-alpine`), zero backend dependencies (`node:http` + `node:sqlite`), React + Recharts dashboard, SSE realtime updates, Anomaly Guard, Burn Rate forecasts, and Telegram Bot alerts.
- **Windows Push Agent (`agent/`):** Stateless zero-dependency Node.js script polling `agy -p "/usage" --output-format json` (`0` tokens) every 5 minutes via Windows Task Scheduler.

---

## 1. Deploy Server (Linux Home Server + Docker Compose)

1. Copy this folder to your Home Server and create `.env`:
   ```bash
   cp .env.example .env
   ```
2. Edit `.env`:
   - `INGEST_API_KEY`: set a long random secret (shared with Windows `agent/.env`).
   - `HOST_PORT`: host port exposed by Docker Compose (default `4789`, mapped to container port `4789`).
   - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID`: optional, for low-quota / anomaly / reset-ready alerts (create bot via `@BotFather`, get chat ID via `@userinfobot`).
   - `DASHBOARD_URL`: URL you use over Tailscale/VPN/Cloudflare Access (shown inside Telegram alerts).
   - `TZ_DISPLAY`: IANA timezone used in Telegram messages (default `Asia/Ho_Chi_Minh`).
   *(SQLite is persisted in the Docker named volume `quota-data` at `/data/quota.db`.)*
3. Start the container:
   ```bash
   docker compose up -d --build
   ```
4. Open `http://<home-server-ip>:4789` (or your private domain) and click **Settings → Send Test Telegram Alert** to verify Telegram.

---

## 2. Install Windows Push Agent

1. Copy `agent\.env.example` to `agent\.env`:
   ```powershell
   Copy-Item .\agent\.env.example .\agent\.env
   ```
2. Set `SERVER_URL` (e.g. `https://quota.your-tailnet.ts.net` or `http://192.168.x.x:4789`), `API_KEY` (must match `INGEST_API_KEY`), and optionally `DEVICE_NAME` (defaults to the PC hostname — useful when running the agent on 2+ machines in parallel).
3. Test manual sync by double-clicking `agent\push-now.bat` (or running `node .\agent\push-agent.mjs`).
4. Enable background 5-minute sync on logon (run in an elevated Administrator PowerShell):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\agent\install-agent.ps1
   ```
   To remove the scheduled task later:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\agent\uninstall-agent.ps1
   ```

> **Multi-device behavior:** Each device tracks its own active account in the **Devices** bar, detects silent account switches automatically when another known account shares an active `reset_time` fingerprint, and holds ambiguous/new-device snapshots in device-scoped **Pending**.

---

## 3. Local Development & Tests

```powershell
# Backend tests (Node 24+)
node --test .\server\test\core.test.mjs

# Run backend locally (serves built web/dist if present)
$env:INGEST_API_KEY="dev-secret"
$env:DATA_DIR=".\data"
node .\server\src\index.mjs

# Frontend dev server with /api proxy to :4789
cd .\web
npm install
npm run dev
```

---

## 4. Telegram Bot Commands & Quick Buttons

When `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set, the server connects via Long Polling (`getUpdates`, no public webhook needed) and registers:

- `/status` (or `/usage [name]`): current quota `%`, burn rate, and last sync time for all accounts.
- `/reset`: sorted reset date/time and countdown for all accounts.
- `/bonusreset [all|gemini|claude|5h|weekly]`: apply a provider bonus reset across the entire pool (also auto-detected with 1-tap Undo).
- `/alerts [on|off|all|inactive]`: toggle automatic alerts and choose whether reset notifications fire for **all accounts** (default) or **inactive only**.
- `/pending`: inspect and resolve held anomaly snapshots directly from Telegram inline buttons.
- `/help`: show command list.
