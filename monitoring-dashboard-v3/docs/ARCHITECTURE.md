# Monitoring Dashboard — Arsitektur Sistem

Dokumen ini menjelaskan desain sistem monitoring multi-device berbasis SSH,
mencakup flow data, komponen, keputusan teknis, API contract, skema database,
dan strategi operasional.

## 1. Ringkasan

Sistem terdiri dari satu layanan backend (Node.js) yang:

1. Menyimpan **registry device** (IP VPN, project, lokasi, Digipos codes, dsb.)
   di SQLite.
2. Secara periodik melakukan **SSH on-demand** ke tiap device untuk mengambil
   metrik (CPU/RAM/GPU/Storage, AnyDesk, processes, network counter).
3. Memanggil endpoint publik Digipos untuk parsing kuota SIM.
4. **Meng-agregasi** counter jaringan menjadi total kuota harian per interface
   dan menyajikan trend (hourly & daily).
5. Menyediakan REST API untuk dikonsumsi frontend (React + Tailwind, di luar
   scope deliverable ini).

Tidak ada agent yang diinstal di device target — cukup user SSH dengan akses
ke beberapa perintah read-only + `systemctl restart <anydesk>` via sudoers.

## 2. Komponen & Tanggung Jawab

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           Monitoring Backend                             │
│                                                                          │
│   ┌──────────────┐      ┌──────────────────┐    ┌────────────────────┐  │
│   │  Express API │      │  Poller Service  │    │  SQLite (WAL)      │  │
│   │              │      │                  │    │                    │  │
│   │ /api/devices │◀────▶│ fast loop (10s)  │◀──▶│ devices            │  │
│   │ /api/monitor │      │ slow loop (60s)  │    │ network_samples    │  │
│   │              │      │ hourly maint     │    │ network_daily      │  │
│   └─────┬────────┘      └────────┬─────────┘    │ digipos_samples    │  │
│         │                        │              │ action_log         │  │
│         │                        │              └────────────────────┘  │
│         │                        ▼                                      │
│         │                ┌──────────────────┐    ┌────────────────────┐ │
│         │                │  SSH Executor    │    │  In-Memory Cache   │ │
│         │                │  (connection     │    │  (node-cache)      │ │
│         └───────────────▶│   pool)          │    │  metrics, digipos, │ │
│                          └────────┬─────────┘    │  net-sample deltas │ │
│                                   │              └────────────────────┘ │
└───────────────────────────────────┼─────────────────────────────────────┘
                                    │
                                    ▼
                    ┌───────────────────────────────┐
                    │  VPN (tun0)                   │
                    │                               │
                    │  ┌──────────┐    ┌──────────┐ │
                    │  │ Device A │    │ Device B │ │ …
                    │  │  sshd    │    │  sshd    │ │
                    │  └──────────┘    └──────────┘ │
                    └───────────────────────────────┘
```

### Per-file mapping

| Concern | File |
| --- | --- |
| HTTP server, middleware, graceful shutdown | `backend/src/index.js` |
| Konfigurasi runtime (env vars) | `backend/src/config.js` |
| Skema & prepared statements | `backend/src/db/schema.sql`, `db/database.js` |
| SSH pool + batch exec | `backend/src/services/sshExecutor.js` |
| CPU/RAM/GPU/Storage/AnyDesk/Cronjob | `backend/src/services/utilizationMonitor.js` |
| Process counts (livestream/feeder/docker) | `backend/src/services/processMonitor.js` |
| Network counter sampling + nethogs | `backend/src/services/networkMonitor.js` |
| Daily/hourly rollup + trend | `backend/src/services/networkAggregator.js` |
| Digipos fetch + HTML/JSON parsing | `backend/src/services/digiposService.js` |
| Poller (fast + slow + maintenance) | `backend/src/services/pollerService.js` |
| Pure parsers (unit-tested) | `backend/src/utils/parsers.js` |
| Cache, logger | `backend/src/utils/{cache,logger}.js` |
| Endpoints | `backend/src/routes/{devices,monitor}.js` |
| Validation (Zod) & error handling | `backend/src/middleware/*` |

## 3. Flow Data

### 3.1 Registrasi device

```
User (frontend)
   │
   ▼
POST /api/devices       { projectName, location, vpnIp, sshUser, digiposCodes, interfaces, … }
   │
   ▼
routes/devices.js → Zod validate → stmts.insertDevice → 201 Created + row JSON
                                         │
                                         ▼
                       Poller picks it up on next tick (no restart)
```

### 3.2 Fast monitoring loop (tiap `POLL_INTERVAL_MS`, default 10s)

Untuk tiap device secara paralel:

```
pollerService.pollOneDevice(device)
   ├── execBatch(device, { top, nproc, df, nvidia, storageType })   → utilization
   ├── execBatch(device, { pgrep livestream/feeder, docker ps })    → processes
   ├── execBatch(device, { systemctl, anydesk --get-id, --version }) → anydesk
   └── exec(device, 'cat /proc/net/dev')                            → network sample
          │
          ├── diff vs cached prev sample      → live rx/tx Bps
          ├── insert into network_samples     → bahan agregasi harian
          └── cache netSampleKey(deviceId)    → prev for next tick
```

Hasil gabungan disimpan di cache `metrics:<deviceId>` selama
`CACHE_METRICS_TTL_SEC` (20s). API `GET /api/monitor/:id` selalu membaca cache
ini (O(1)) supaya UI bisa polling tiap ~5s tanpa memicu SSH ulang.

### 3.3 Slow loop (tiap `DIGIPOS_INTERVAL_MS`, default 60s)

```
For each device:
  codes = JSON.parse(device.digipos_codes)
  For each code:
    fetch(https://digipos.telkomsel.com/simcardchecking/{code})
    ├── detect content-type
    │   ├── JSON  → pickQuotaFromObject (walks keys: quotaRemain/sisaKuota/…)
    │   └── HTML  → parseDigiposHtml (NEXT_DATA / __INITIAL_STATE__ / scrape)
    ├── INSERT digipos_samples  (full row + truncated raw body)
    └── cacheSet digiposKey(code) TTL 90s

On fetch failure → serve last successful sample from digipos_samples, flagged `stale: true`.
```

### 3.4 Hourly maintenance (cron: minute 5 of every hour)

```
For each device:
  rollupDay(id, yesterday)       # seal
  rollupDay(id, today)           # refresh
Prune network_samples older than 7 days.
```

### 3.5 Operator action (contoh: restart AnyDesk)

```
POST /api/monitor/:id/anydesk/restart
   │
   ▼
SSH: systemctl restart anydesk 2>&1 || service anydesk restart 2>&1
   │
   ▼
INSERT action_log (success, stdout, stderr)
   │
   ▼
200 { stdout, stderr, code }
```

## 4. Strategi SSH & Command Inventory

### 4.1 Connection pooling

SSH handshake mahal (~200ms di jaringan sehat, jauh lebih lama lewat VPN
publik). `sshExecutor.js` memelihara satu `NodeSSH` per device, di-reuse
selama `SSH_REUSE_TTL_MS` (default 60s). Tiap device juga dibatasi
`SSH_CONCURRENCY_PER_DEVICE` (default 2) — jauh di bawah `MaxSessions`
sshd default 10.

### 4.2 Command yang dijalankan

| Tujuan | Perintah | Hak akses |
| --- | --- | --- |
| CPU, RAM, load | `top -bn1 \| head -n 20` | user biasa |
| Core count | `nproc` | user biasa |
| Storage + SSD/HDD | `df -B1 --output=…` + `cat /sys/block/*/queue/rotational` | user biasa |
| GPU | `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total …` | user biasa |
| AnyDesk ID + status | `anydesk --get-id`, `systemctl is-active anydesk`, `anydesk --version` | user biasa |
| AnyDesk restart | `systemctl restart anydesk` | perlu sudoers NOPASSWD untuk unit ini |
| Cronjob user | `crontab -l` | user biasa |
| Cronjob sistem | `cat /etc/crontab`, `ls /etc/cron.d` | user biasa |
| Livestream count | `pgrep -af 'binutils' \| wc -l` | user biasa |
| AI feeder count | `pgrep -af 'python.*(-f feeder\|feeder)' \| wc -l` | user biasa |
| Docker count | `docker ps -q \| wc -l` | user dalam grup docker |
| Network counter | `cat /proc/net/dev` | user biasa |
| nethogs (on-demand) | `sudo -n nethogs -t -c N -d 1` | `cap_net_admin,cap_net_raw` via `setcap` pada biner (direkomendasikan) |

### 4.3 Minimal sudoers (example)

```
# /etc/sudoers.d/monitoring
monitor  ALL=(root) NOPASSWD: /bin/systemctl restart anydesk, /usr/sbin/service anydesk restart
```

`setcap` approach (lebih aman dari sudo untuk nethogs):

```
sudo setcap cap_net_admin,cap_net_raw+ep /usr/sbin/nethogs
```

## 5. Logika Parsing Digipos

Digipos Telkomsel kadang mengubah markup halaman SIM checking tanpa
pengumuman. Parser di `digiposService.js` didesain multi-strategi:

1. **`__NEXT_DATA__`** – banyak halaman Telkomsel memakai Next.js. Jika ada
   `<script id="__NEXT_DATA__" type="application/json">`, parse JSON-nya
   dan cari key: `quotaRemain`, `sisaKuota`, `quotaTotal`, `msisdn`,
   `expiresAt`, `namaPaket`.
2. **`window.__INITIAL_STATE__`** – pattern lain yang sering muncul di SPA.
3. **HTML scrape** – fallback. Cari:
   - `Sisa Kuota … <tag>12.34 GB</tag>`
   - `Total Kuota … <tag>…</tag>`
   - `08xxxxxxxxxx` untuk MSISDN
   - label paket (“Kuota Utama”, “Kuota Internet”).
4. **Graceful degradation** – bila fetch gagal (timeout / rate limit), API
   mengembalikan sample terakhir dari `digipos_samples` dengan flag
   `stale: true, staleSince: <timestamp>`.

`parseSizeToBytes()` mengonversi "12.34 GB", "512 MB", "1,234 KB" → bytes.
Ini membuat semua angka yang disimpan di DB berada dalam satu satuan (byte),
sehingga trend & perbandingan antar paket tidak perlu normalisasi tambahan.

## 6. Agregasi Network Harian

Input utama adalah `/proc/net/dev` — counter kumulatif per interface yang
selalu naik dari 0 (atau dari titik boot terakhir).

### 6.1 Tantangan

| Masalah | Solusi |
| --- | --- |
| Interface reset / reboot → counter mendadak turun | Jumlahkan hanya **delta positif** antar sample berurutan. |
| Sample gap panjang (API down) | Gunakan sample awal & akhir hari; delta positif cukup untuk total hari. |
| Multi-interface (tun0, eth0, wlan0…) | Agregasi per interface dulu, baru dijumlahkan jadi total device. |
| Perbedaan timezone operator vs UTC | Simpan `sampled_at` UTC, group by `date(sampled_at, 'localtime')`. |

### 6.2 Pseudocode

```js
function sumPositiveDeltas(samples) {
  let total = 0
  for (i = 1; i < samples.length; i++) {
    const delta = samples[i] - samples[i - 1]
    if (delta > 0) total += delta
  }
  return total
}

function computeDay(deviceId, day) {
  const rows = db.all(
    `SELECT iface, rx_bytes, tx_bytes FROM network_samples
      WHERE device_id = ? AND date(sampled_at, 'localtime') = ?
      ORDER BY sampled_at ASC`, deviceId, day)
  const grouped = groupBy(rows, 'iface')
  return Object.entries(grouped).map(([iface, list]) => ({
    iface,
    rxBytes: sumPositiveDeltas(list.map(r => r.rx_bytes)),
    txBytes: sumPositiveDeltas(list.map(r => r.tx_bytes)),
  }))
}
```

Hasilnya di-upsert ke `network_daily(device_id, iface, day, rx_bytes, tx_bytes)`.

### 6.3 Trend untuk UI

- `hourly`: 24 titik terakhir, satu per jam per interface
  (`stmts.netSamplesHourly`). Cocok untuk line chart harian.
- `daily`: N hari terakhir (`days` query param, default 7)
  (`stmts.netDailyRange`). Cocok untuk bar chart mingguan.

## 7. Skema Database

```
devices(id PK, project_name, location, vpn_ip UNIQUE, ssh_user, ssh_port,
        auth_method[key|password], password_enc, digipos_codes JSON[],
        interfaces JSON[], anydesk_unit, created_at, updated_at)

network_samples(id PK, device_id FK→devices, iface, rx_bytes, tx_bytes, sampled_at)
  INDEX (device_id, sampled_at)

network_daily(device_id FK, iface, day YYYY-MM-DD, rx_bytes, tx_bytes, updated_at)
  PRIMARY KEY (device_id, iface, day)

digipos_samples(id PK, device_id FK NULL, code, msisdn, quota_label,
                quota_remain_bytes, quota_total_bytes, expires_at, raw,
                sampled_at)
  INDEX (code, sampled_at)

action_log(id PK, device_id FK NULL, action, actor, success, stdout, stderr, created_at)
```

SQLite dijalankan dalam mode WAL supaya poller yang sering `INSERT` tidak
memblokir pembacaan API.

## 8. API Contract

Semua endpoint di-namespace `/api`, berformat JSON, dan menerapkan rate-limit
240 req/min per IP. Error payload:

```json
{ "error": "validation_error", "message": "validation failed", "details": [ … ] }
```

### 8.1 Devices

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/devices` | `{ projectName, location?, vpnIp, sshUser?, sshPort?, authMethod?, password?, digiposCodes?, interfaces?, anydeskUnit? }` | 201 `DeviceDTO` |
| GET | `/api/devices` | — | 200 `DeviceDTO[]` |
| GET | `/api/devices/:id` | — | 200 `DeviceDTO` |
| PATCH | `/api/devices/:id` | partial `DeviceDTO` | 200 updated `DeviceDTO` |
| DELETE | `/api/devices/:id` | — | 204 |

```ts
type DeviceDTO = {
  id: number
  projectName: string
  location: string | null
  vpnIp: string
  sshUser: string
  sshPort: number
  authMethod: 'key' | 'password'
  digiposCodes: string[]
  interfaces: string[]   // e.g. ['tun0', 'eth0']
  anydeskUnit: string
  createdAt: string
  updatedAt: string
}
```

### 8.2 Monitor

| Method | Path | Query | Description |
| --- | --- | --- | --- |
| GET | `/api/monitor` | — | Ringkasan semua device + latest cached snapshot |
| GET | `/api/monitor/:id` | — | Latest cached snapshot (fallback to cold poll) |
| POST | `/api/monitor/:id/refresh` | — | Force poll sekarang juga |
| GET | `/api/monitor/:id/usage` | `days` (1–30, default 7) | Daily + hourly network usage |
| GET | `/api/monitor/:id/cronjobs` | — | `crontab -l` + `/etc/crontab` + `/etc/cron.d` |
| POST | `/api/monitor/:id/anydesk/restart` | — | Eksekusi `systemctl restart`; audit-logged |
| GET | `/api/monitor/:id/nethogs` | `seconds` (1–30, default 3) | Breakdown traffic per-proses (on-demand) |
| GET | `/api/monitor/:id/digipos` | — | Semua Digipos code milik device |
| POST | `/api/monitor/:id/digipos/refresh` | — | Force refresh Digipos (bypass cache) |
| GET | `/api/monitor/digipos/lookup` | `code` | Lookup Digipos ad-hoc (tanpa device) |

### 8.3 Shape `GET /api/monitor/:id`

```json
{
  "deviceId": 1,
  "ok": true,
  "updatedAt": "2026-04-24T08:01:12.412Z",
  "utilization": {
    "cpu":     { "percent": 37.2, "cores": 8, "load": [1.12, 1.03, 0.95] },
    "ram":     { "percent": 62.4, "totalMB": 15999, "usedMB": 9983 },
    "gpu":     [{ "utilPct": 15, "memUsedMB": 1024, "memTotalMB": 8192, "memPct": 12.5 }],
    "storage": [{ "source": "/dev/sda1", "mount": "/", "fstype": "ext4",
                  "sizeBytes": 250000000000, "usedBytes": 120000000000,
                  "availBytes": 130000000000, "usedPct": 48.0, "type": "SSD" }]
  },
  "processes": {
    "livestream": { "count": 4, "processes": [ { "pid": 1234, "cmd": "…" } ] },
    "aiFeeder":   { "count": 1, "processes": [ … ] },
    "docker":     { "count": 3, "containers": [ { "id": "abc", "image": "nginx", "names": "web", "status": "Up 2 hours" } ] }
  },
  "anydesk":   { "installed": true, "running": true, "status": "on", "id": "123456789", "version": "6.1.0", "unit": "anydesk" },
  "network": {
    "sampledAt": "2026-04-24T08:01:12.401Z",
    "interfaces": {
      "tun0": { "rxBytesCumulative": 9123456789, "txBytesCumulative": 4321098765, "rxBps": 12345, "txBps": 6789 },
      "eth0": { "rxBytesCumulative": 123, "txBytesCumulative": 456, "rxBps": 0, "txBps": 0 }
    }
  }
}
```

### 8.4 Shape `GET /api/monitor/:id/usage`

```json
{
  "today": {
    "day": "2026-04-24",
    "perInterface": [
      { "iface": "tun0", "rxBytes": 1234567890, "txBytes": 234567890 },
      { "iface": "eth0", "rxBytes": 456, "txBytes": 789 }
    ],
    "total": { "rxBytes": 1234568346, "txBytes": 234568679, "combinedBytes": 1469137025 }
  },
  "hourly": [
    { "hour": "2026-04-23 09:00:00", "iface": "tun0", "rx_delta": 123456, "tx_delta": 23456 },
    …
  ],
  "daily": [
    { "day": "2026-04-18", "iface": "tun0", "rx_bytes": 987654321, "tx_bytes": 123456789 },
    …
  ]
}
```

## 9. Keputusan Teknis Penting (ADR-Style)

### ADR-1: SSH on-demand (tanpa agent)

**Konteks.** Jumlah device target puluhan, bukan ribuan. Operator tidak
selalu bisa/ingin menginstal agent tambahan.

**Keputusan.** Pakai SSH langsung ke tiap device, dengan connection pool.

**Konsekuensi.** Lebih sederhana (no agent deploy), tapi tiap command
terbatas latency SSH. Mitigasi: batch command dalam satu session, cache
hasil di memori.

### ADR-2: SQLite (WAL) + in-memory cache

**Konteks.** Operator ingin trend harian (chart) + responsiveness real-time.

**Keputusan.** SQLite dengan WAL untuk registry + time-series; `node-cache`
untuk hot data (metrics snapshot, Digipos).

**Konsekuensi.** Zero-config, mudah backup (1 file). Trade-off: tidak cocok
untuk skala ribuan device atau retensi tahunan (pakai TimescaleDB/Influx
jika perlu).

### ADR-3: Parsing Digipos multi-strategi

**Konteks.** Markup Digipos tidak stabil antar rilis.

**Keputusan.** Coba JSON embed → `__INITIAL_STATE__` → HTML scrape → stale
fallback dari DB.

**Konsekuensi.** Parser lebih kompleks tapi tahan banting. Saat semua
strategi gagal, UI tetap punya data terakhir + flag `stale`.

### ADR-4: Agregasi dengan "sum of positive deltas"

**Konteks.** Counter `/proc/net/dev` kadang reset tanpa peringatan.

**Keputusan.** Alih-alih `max − min`, jumlahkan delta positif antar sample.

**Konsekuensi.** Aman terhadap reboot/counter wrap. Cost: butuh minimal 2
sample per hari (terpenuhi dengan poll 10s).

### ADR-5: Dua loop polling

**Konteks.** Digipos HTTP jauh lebih mahal daripada SSH lokal.

**Keputusan.** Fast loop (10s) untuk SSH, slow loop (60s) untuk Digipos.

**Konsekuensi.** UI freshness tetap tinggi tanpa hammer Digipos endpoint.

## 10. Operasional

### 10.1 Keamanan

- SSH key disimpan di volume `./keys` read-only, dimount sebagai
  `/keys/id_rsa` di container.
- Password auth didukung **hanya untuk dev**; disimpan base64 di DB. Untuk
  produksi: ganti dengan secret store (Vault / AWS Secrets Manager).
- Rate-limit 240/min per IP pada `/api`.
- Container non-root (`app` UID 10001), `helmet()` HTTP headers.
- Tidak ada autentikasi end-user bawaan — tambahkan di reverse proxy (nginx
  basic auth / OIDC) atau implementasikan di level middleware sebelum go-live.

### 10.2 Observability

- Log terstruktur via `pino` (JSON di production, pretty di dev).
- HTTP access log via `morgan`.
- `/healthz` dan `/readyz` untuk liveness/readiness probe.
- Setiap operator action (restart AnyDesk, dsb.) di-audit ke `action_log`.

### 10.3 Deployment

- Target: Docker Compose on Linux box yang satu VPN dengan device.
- Jalankan `docker compose up --build` setelah menyiapkan `./keys/id_rsa`.
- DB persisten di named volume `db-data`.
- Upgrade: `docker compose build && docker compose up -d` — migration
  idempotent (`CREATE TABLE IF NOT EXISTS`).

### 10.4 Scaling

- Single-node cukup untuk ≤ ~100 device dengan interval 10s
  (SSH command latency 200ms, paralel penuh).
- Jika device > 200: split jadi beberapa worker (env `WORKER_INDEX`,
  `WORKER_COUNT`) yang masing-masing handle subset device berdasar
  `deviceId % WORKER_COUNT`.
- Untuk retensi > 7 hari pada `network_samples`: ganti SQLite dengan
  TimescaleDB atau pindahkan sample harian ke S3/parquet.

## 11. Frontend (Rekomendasi, di luar scope deliverable)

Karena stack yang diminta adalah React + Tailwind, frontend tinggal
mengkonsumsi API di atas:

- **Add Device form** → POST `/api/devices`
- **List card per device** → GET `/api/monitor` (refresh 5–10s)
- **Detail card** (dropdown) → GET `/api/monitor/:id`
- **Daily usage chart** → GET `/api/monitor/:id/usage?days=7`
- **Modal cronjob** → GET `/api/monitor/:id/cronjobs`
- **AnyDesk restart button** → POST `/api/monitor/:id/anydesk/restart`
- **Digipos cards** → GET `/api/monitor/:id/digipos`
- **Dark mode** → Tailwind `dark:` variants + `class` strategy.
- Chart library: Recharts / ApexCharts (Grafana-style memanfaatkan
  `ReferenceLine` untuk threshold kuota).

## 12. Roadmap Singkat

1. Auth layer (OIDC / password + 2FA) sebelum production.
2. WebSocket push (socket.io) sebagai alternatif polling 10s → real-time.
3. Alerting (Telegram/Slack webhook) saat AnyDesk OFF, kuota < threshold.
4. Multi-tenant (org_id) + RBAC.
5. Secret store integration (Vault / Doppler) untuk SSH password.
