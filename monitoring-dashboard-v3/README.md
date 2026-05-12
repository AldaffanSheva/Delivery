# Monitoring Dashboard

SSH-based monitoring service untuk multi-device / multi-project:
Digipos quota, VPN traffic harian, AnyDesk, cronjobs, utilization, process counts
(livestream, AI feeder, Docker).

> Stack: Node.js 20 + Express + SQLite (better-sqlite3) + node-ssh + undici.
> GUI: single-file React + Tailwind (CDN-loaded, dilayani backend di port 4000).

## Fitur yang sudah tercover

| Kebutuhan | Endpoint utama | Service |
| --- | --- | --- |
| Registrasi device (IP VPN, project, lokasi) | `POST /api/devices` | `routes/devices.js` |
| Multi device / multi project | `GET /api/devices` | `routes/devices.js` |
| Digipos quota (multiple link, auto refresh) | `GET /api/monitor/:id/digipos`, `GET /api/monitor/digipos/lookup?code=…` | `services/digiposService.js` |
| Total usage kuota harian (agregasi) | `GET /api/monitor/:id/usage?days=7` | `services/networkAggregator.js` |
| VPN traffic per interface (tun0, eth0, …) | bagian `network` di `GET /api/monitor/:id` | `services/networkMonitor.js` |
| nethogs sent/received on-demand | `GET /api/monitor/:id/nethogs?seconds=3` | `services/networkMonitor.js` |
| AnyDesk ID + status ON/OFF | bagian `anydesk` di `GET /api/monitor/:id` | `services/utilizationMonitor.js` |
| Auto restart AnyDesk | `POST /api/monitor/:id/anydesk/restart` | `services/utilizationMonitor.js` |
| Cronjob checker | `GET /api/monitor/:id/cronjobs` | `services/utilizationMonitor.js` |
| CPU + core, RAM, GPU, SSD/HDD | bagian `utilization` di `GET /api/monitor/:id` | `services/utilizationMonitor.js` |
| Process counts (livestream / feeder / docker) | bagian `processes` di `GET /api/monitor/:id` | `services/processMonitor.js` |
| Auto refresh (5–10 detik) | poller internal tiap `POLL_INTERVAL_MS` | `services/pollerService.js` |
| Dashboard overview semua device | `GET /api/monitor` | `routes/monitor.js` |
| Compact summary JSON (RAM / SSD root / Docker total / cron user+root) | `GET /api/monitor/:id/summary` | `services/summaryService.js` |

Dokumentasi arsitektur lengkap ada di [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Quickstart (Docker Compose)

```bash
# 1. Siapkan SSH key (akan di-mount read-only ke container)
mkdir -p keys
cp ~/.ssh/id_rsa keys/id_rsa && chmod 600 keys/id_rsa

# 2. Build + run
docker compose up --build

# 3. Buka GUI di browser
#    http://localhost:4000
#    → klik "+ Add Device" untuk registrasi device pertama
```

GUI menyediakan semua fitur lewat klik: register/edit/delete device, lihat
CPU/RAM/GPU/Storage, hitung process, AnyDesk ID + restart, cronjob viewer,
nethogs on-demand, kuota Digipos per code, dan grafik usage harian/jam.
Kalau lebih suka curl, contohnya:

```bash
# Register lewat API
curl -X POST http://localhost:4000/api/devices \
  -H 'content-type: application/json' \
  -d '{
    "projectName": "Warung Sinar Jaya",
    "location": "Surabaya",
    "vpnIp": "10.8.0.12",
    "sshUser": "ops",
    "digiposCodes": ["ABC123","DEF456"],
    "interfaces": ["tun0","eth0"]
  }'

# Lihat snapshot
curl http://localhost:4000/api/monitor/1 | jq
```

## Quickstart (local, tanpa Docker)

Butuh Node 20+, build toolchain untuk `better-sqlite3`.

```bash
cd backend
cp ../.env.example .env
mkdir -p data keys
cp ~/.ssh/id_rsa keys/id_rsa && chmod 600 keys/id_rsa
npm install
npm run migrate
npm run dev
```

## Persiapan device target

Jalankan sekali per VPN-IP untuk menginstal toolchain monitoring (nethogs,
docker, cron, dsb.):

```bash
scp scripts/device-prep.sh ops@10.8.0.12:/tmp/
ssh ops@10.8.0.12 'sudo bash /tmp/device-prep.sh'
```

## Compact summary endpoint (sudo-required)

`GET /api/monitor/:id/summary` returns a compact JSON for quick dashboards:

```json
{
  "ram": "3.1G / 7.6G (40.79%)",
  "ssd": "200G / 512G (41%)",
  "docker_total": 5,
  "cron_user": "*/5 * * * * /usr/bin/backup.sh;0 2 * * * /opt/cleanup.sh",
  "cron_root": "@reboot /opt/init.sh"
}
```

Notes:
- `ssd` reports the root filesystem `/` only (OS storage).
- `docker_total` counts ALL containers (running + stopped) using `docker ps -aq | wc -l` under sudo.
- `cron_user` is `crontab -l` of the SSH user; `cron_root` is `sudo crontab -l`. Newlines are replaced with `;`.

The endpoint runs privileged commands via `sudo -S`. The sudo password is stored
**base64-encoded** in SQLite (DEV ONLY — not encryption). There are two ways
to seed it; either is fine and the per-device value always wins.

### A) Per-device (preferred) — via the dashboard form

Open the device's "✎ Edit" form (or "+ Add" for a new device) and fill the
**Sudo Password** field. Leave the field blank when editing to keep the existing
value. The field is the password the remote SSH user is asked for when running
`sudo`.

Then click the **🔑 Test Sudo** button on the expanded device card. It runs
`sudo docker ps -q | wc -l` exactly once with the stored password and shows:

- `dockerCount` — the number returned (this is what the dashboard graphs).
- `whoami` — the SSH user we logged in as.
- `sudo -n -l` — what sudoers thinks that user is allowed to do.

If the password is wrong you get a 401 with a clear "❌ Sudo authentication
failed" alert. If no password is configured for this device (and no global one
either) you get a 412 with a hint to set one.

### B) Global fallback — CLI seed

```bash
cd backend
npm run set-sudo-password           # interactive (prompt hides input)
# or non-interactive:
echo "PWD" | npm run set-sudo-password -- --stdin
# clear:
npm run set-sudo-password -- --clear
```

This value is used for any device whose own `sudo_password_enc` column is
NULL, so it's a convenient default for fleets where every device has the
same root password.

### Inspecting / verifying the stored value

The plaintext is **never** returned over HTTP. To see what's configured:

```
GET /api/monitor/:id/sudo/info     →  { "configured": true,
                                        "length": 4,
                                        "source": "device" | "global" | "none" }
```

To inspect (or recover) the actual password — dev only, requires shell access
to the SQLite file:

```bash
# 1. Per-device value:
docker compose exec api sqlite3 /data/monitoring.db \
  "SELECT id, project_name, sudo_password_enc FROM devices WHERE id = 1"
# → 1|MyDevice|MTIzNA==
echo "MTIzNA==" | base64 -d
# → 1234

# 2. Global fallback (legacy CLI seed):
docker compose exec api sqlite3 /data/monitoring.db \
  "SELECT key, value FROM credentials WHERE key = 'sudo_password_b64'"
echo "<value>" | base64 -d
```

Security details:
- The plaintext password never appears on a command line and is never logged.
  The logger only ever records its byte length.
- It travels to the device only on the SSH stdin channel (already encrypted).
- On the remote host, the password is read into a shell variable, used to prime `sudo -v`, then `unset`. Subsequent `sudo -n` calls reuse the cached credential.
- Treat `data/monitoring.db` like an SSH private key (restrict file mode, never commit).

## Testing

```bash
cd backend
npm test   # menjalankan test parser (lihat tests/parsers.test.js)
```

## Layout

```
monitoring-dashboard/
├── README.md
├── docker-compose.yml
├── .env.example
├── docs/
│   └── ARCHITECTURE.md
├── scripts/
│   └── device-prep.sh
└── backend/
    ├── Dockerfile
    ├── package.json
    ├── public/
    │   └── index.html          # single-file React + Tailwind GUI (CDN)
    ├── src/
    │   ├── index.js            # entrypoint (Express + graceful shutdown)
    │   ├── config.js
    │   ├── db/
    │   │   ├── schema.sql
    │   │   ├── database.js     # prepared statements
    │   │   └── migrate.js
    │   ├── middleware/
    │   ├── routes/
    │   │   ├── devices.js
    │   │   └── monitor.js
    │   ├── services/
    │   │   ├── sshExecutor.js      # koneksi pool, batch exec
    │   │   ├── pollerService.js    # fast + slow loop
    │   │   ├── utilizationMonitor.js
    │   │   ├── processMonitor.js
    │   │   ├── networkMonitor.js   # /proc/net/dev + nethogs
    │   │   ├── networkAggregator.js# daily rollup + trend
    │   │   └── digiposService.js
    │   └── utils/
    │       ├── parsers.js           # pure parsers (unit-tested)
    │       ├── cache.js
    │       └── logger.js
    └── tests/
        └── parsers.test.js
```
