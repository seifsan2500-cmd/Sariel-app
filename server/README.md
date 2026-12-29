# Edwin Hosting API v2.0.0

Edwin is a single-owner hosting manager. The Android app talks to this API; the API creates and controls separate Docker containers for uploaded Node.js, Python, and Bun projects.

## Requirements

- A Linux VPS or dedicated host with Docker Engine and Docker Compose.
- At least 2 GB RAM recommended for the API plus workloads.
- A domain with HTTPS in production.
- This is not compatible with ordinary shared hosting that blocks Docker, privileged daemon access, or long-running processes.

## Deploy

1. Create an absolute host directory for data (for example `/opt/edwin-data`).
2. Copy the repository-root `.env.example` to `.env` and set `EDWIN_HOST_DATA_DIR=/opt/edwin-data`.
3. Copy `server/.env.example` to `server/.env`.
4. Set a unique `EDWIN_ADMIN_PASSWORD` (12+ characters) and `EDWIN_SESSION_SECRET` (32+ random characters) in `server/.env`.
5. Review the resource limits and server count.
6. From the repository root run `docker compose up -d --build`.
7. Put the service behind an HTTPS reverse proxy before exposing it publicly.
8. Enter the HTTPS API URL in the Edwin Android app.

## Use

- Sign in with the single owner password; no third-party hosting account is used.
- Create a server and select Node.js (20/22/24), Python (3.11/3.12/3.13), or Bun (1).
- Upload a ZIP archive containing the project files.
- Set the startup command (for example `node index.js`) and start the server.
- Use the console to inspect logs and stop/restart the workload.
- Open **مدير الملفات** to upload individual files, create folders/files, edit text files, download files, and delete entries.
- Use **لوحة البوت والإضافات** to save an HTTP/HTTPS dashboard URL for a bot and open it in Edwin.
- Upload a plugin ZIP per server to install it in that server's `plugins/` directory; enable/disable or remove it from the plugin manager. An optional `edwin-plugin.json` manifest may contain `name`, `version`, and `description`.
- Plugin archives are stored as files only and are never executed automatically. Review third-party plugin code before using it. Android WebView is a browser, not a Chromium extension host; browser extensions are not installed into the in-app browser.
- The Android app includes an internal HTTP/HTTPS browser. WebView stores its own site cookies locally so normal sign-in sessions can persist. Edwin does not expose raw cookies for extraction or transfer, and cannot bypass site, network, or regional blocks.
- Open **إعدادات التشغيل** to change the runtime, startup command, environment variables, RAM limit, and CPU limit. Saving startup settings removes the old container so the next start recreates it with the new configuration.

## Security

The API controls the Docker daemon, which is effectively host-level authority. Do not expose it without HTTPS and a strong password. Do not share this single-owner panel with untrusted users. Containers have memory/CPU/PID limits, dropped Linux capabilities, and no-new-privileges, but Docker containers are not a substitute for a hardened multi-tenant sandbox. The default bridge network permits outbound network access for bots. No host ports are published for workloads by default.

## Capacity and free hosting

Set `EDWIN_MAX_SERVERS=0` to remove the software server-count cap; set a positive number to enforce a cap. This does not make capacity infinite: every running workload consumes real CPU, RAM, disk, and network capacity. This project does not bypass a hosting provider's quotas or restrictions. A normal shared/free web host generally cannot run this Docker manager; use a Docker-enabled Linux host you control. The API port is bound to `127.0.0.1:8080` by default; expose it through an HTTPS reverse proxy rather than publishing the raw API port directly.
