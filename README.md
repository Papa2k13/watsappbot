# EMOXX WEB PANEL — Render Ready

Private web dashboard for the supplied Baileys WhatsApp bot source.

## Included

- Responsive premium dark-glass dashboard
- Private admin password login with signed, HttpOnly session cookie
- Basic login-attempt throttling
- WhatsApp session list, connection status and pairing-code display
- Add a WhatsApp session from the dashboard\n- Dashboard Auto Connect All, manual refresh, and 4-second auto-refresh\n- Upload a custom menu image from the dashboard for the WhatsApp +menu command\n- Fixed WhatsApp pairing code configuration (8-character WhatsApp limit)\n- Anime-eye inspired transparent glass styling
- Original bot handlers retained in `bot-core.mjs`
- Configurable `DATA_DIR` and `AUTH_DIR` for persistent storage
- `/healthz` health-check endpoint
- Instagram/Pinterest media downloader dependency installed from `requirements.txt` during Render build
- Render Blueprint file (`render.yaml`)

> This is the web-panel milestone, not a complete visual editor for every bot setting. Existing WhatsApp commands/features remain in the bot core and are used through WhatsApp.

## Deploy on Render (recommended)

1. Extract this ZIP on your device/computer.
2. Create a **private** GitHub repository.
3. Upload the contents of the `EMOXX-WEB-PANEL` folder to the repository root. `package.json`, `server.mjs`, `bot-core.mjs`, and `render.yaml` must be at the repository root.
4. In Render, choose **New → Blueprint** and connect that GitHub repository. Render reads `render.yaml`.
5. In the Render environment settings, keep `ADMIN_PASSWORD=emoxxbot` if you want the existing panel login code unchanged. The app also defaults to `emoxxbot` when the variable is not set. Keep it private.
6. Deploy and open the Render service URL.

The Blueprint creates a web service and requests a 1 GB persistent disk mounted at `/var/data`. If your Render plan does not support persistent disks, choose a plan that does or configure another persistent storage solution. **Without persistent storage, WhatsApp login files can be lost on restart/redeploy and you may need to pair again.**

Set `WHATSAPP_PAIRING_CODE=emoxradh` for the fixed 8-character WhatsApp pairing code. The exact requested string `emoxradha` has 9 characters, but WhatsApp pairing codes are limited to 8 characters, so the build uses `emoxradh`. The Blueprint generates `SESSION_SECRET`. Keep it private and do not change it unnecessarily, because changing it signs out active dashboard sessions.

## Manual Render setup (if not using Blueprint)

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/healthz`

Set these environment variables:

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `HOST` | `0.0.0.0` |
| `ADMIN_PASSWORD` | `emoxxbot` (unchanged panel login code) |
| `SESSION_SECRET` | Random secret (32+ characters) |
| `DATA_DIR` | `/var/data/data` |
| `AUTH_DIR` | `/var/data/auth` |
| `WHATSAPP_PAIRING_CODE` | `emoxradh` (8 characters) |\n| `PHANTOM_OSINT_API_KEY` | Your provider API key (optional; required for number lookup) |

Attach a persistent disk mounted at `/var/data`. Render provides `PORT` automatically; do not hardcode it. The build command installs `yt-dlp` using `requirements.txt`; keep this file in the repository root. If Python is unavailable in your selected Render environment, use a runtime/environment that provides `python3`.

## Local test

Requires Node.js 20 or newer.

```bash
cp .env.example .env
# Edit .env and set ADMIN_PASSWORD and SESSION_SECRET.
# For local testing, change DATA_DIR and AUTH_DIR to ./data and ./auth.
npm install
npm start
```

Open `http://localhost:3000`.

## GitHub upload — important

Upload the project files and the `public/` folder. Do **not** upload:
- `.env`
- `auth/`
- `data/`
- `node_modules/`

The included `.gitignore` excludes these. Never publish WhatsApp auth/session files, pairing codes, passwords, or API keys.

## Security and account notes

- The uploaded source's third-party API keys were replaced with environment-variable lookups. If any original key was previously exposed, revoke/rotate it with its provider.
- Add only WhatsApp numbers/accounts you own or are authorized to administer.
- Pairing codes and the `auth/` directory grant access to WhatsApp sessions. Keep them private and back them up securely.
- Use a strong admin password and HTTPS. Render's service URL uses HTTPS.
- Baileys is an unofficial WhatsApp Web integration. Compatibility and account restrictions are controlled by WhatsApp; use responsibly and follow its terms.
