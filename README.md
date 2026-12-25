# AGY Router

Gateway API **OpenAI-compatible** (`/v1/chat/completions`, `/v1/models`) & **Anthropic-compatible** (`/v1/messages`) di atas **Google Antigravity CLI (`agy`)**, lengkap dengan dashboard web mobile-friendly, multi-akun terisolasi, ekstraksi `reasoning_content` (thinking), dan **Cloudflare Quick Tunnel (`trycloudflare.com`)**.

## Kebutuhan Sistem & Pemakaian Resource

| Aspek | Minimum | Rekomendasi |
|---|---|---|
| **Node.js** | `>= 20` (zero-dependency, tanpa `npm install`) | `20 LTS` / `22+` |
| **OS** | Linux (VPS), macOS, Termux/Android | Linux VPS / HP Server 24/7 |
| **RAM** | `512 MB` (total sistem) | `1 GB+` (nyaman saat `agy` spawn) |
| **CPU** | `1 vCPU` | `1–2 vCPU` |
| **Storage** | `~50 MB` (+ ruang cache/profil `agy`) | `500 MB+` |
| **Dependensi** | `git`, `agy` CLI | + `cloudflared` (opsional, Quick Tunnel) |

**Pemakaian Saat Idle (terukur lokal, tanpa request aktif):**
- **RAM `agy-router` (Node.js):** **~`56 MB` RSS** (tanpa `agy` child process; proses `agy` hanya di-spawn saat ada request masuk lalu langsung keluar).
- **CPU saat idle:** **`< 1%`** (zero polling berat; hanya HTTP listener + event loop Node.js).
- **Konsumsi tambahan saat ada request:** sementara naik sesuai proses `agy` CLI per request yang aktif (mode default `singleActiveAccount: true`).

## Alur Setup Lengkap

```text
1. Install CLI & Repo → 2. Isi .env → 3. Jalankan Server → 4. Login Akun agy
→ 5. Buat API Key → 6. (Opsional) Quick Tunnel → 7. Pasang di Client / R4xAssist
```

### 1. Instalasi Cepat (1 Perintah)
Pastikan sudah ada **Node.js 20+**, **`git`**, dan **`agy` CLI** (opsional: `cloudflared` untuk Quick Tunnel):

```bash
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-router/main/install.sh | bash
```
Script otomatis meng-clone repo, membuat `.env` dengan `AGY_ROUTER_ADMIN_KEY` acak (`chmod 600`), dan mengecek versi Node.js & `agy` CLI.

*(Manual: `git clone https://github.com/raxixi/agy-router.git && cd agy-router && cp .env.example .env`)*

### 2. Setup & Kontrol Cepat via CLI (`agy-router`)
Setelah `install.sh`, perintah **`agy-router`** langsung tersedia global di terminal:

```bash
agy-router                  # Menu interaktif (di terminal)
agy-router setup            # Wizard interaktif (.env, Admin Key, systemd/daemon)
agy-router start            # Jalankan service
agy-router stop             # Hentikan service
agy-router restart          # Restart service
agy-router status           # Cek status, port, health & jumlah akun
agy-router accounts         # Lihat daftar akun terdaftar
agy-router key              # Tampilkan Admin Key aktif
agy-router key reset        # Buat Admin Key acak baru & restart otomatis
agy-router key set <key>    # Set Admin Key kustom (min 8 kar) & restart
agy-router logs -f          # Pantau log real-time
agy-router tunnel start     # Nyalakan Cloudflare Quick Tunnel
agy-router env              # Lihat lokasi file & konfigurasi aktif
agy-router update [--check] # Cek atau pull update terbaru & restart
agy-router version          # Tampilkan versi AGY Router
```

> **Catatan Termux / Admin Key:** `install.sh` otomatis membuat symlink ke `$PREFIX/bin/agy-router` di Termux (atau `/usr/local/bin/agy-router` di Linux). `src/config.js` otomatis memuat `.env`, sehingga `npm start`, `agy-router start`, maupun `systemd` selalu memakai `AGY_ROUTER_ADMIN_KEY` yang sama.

### 3. Manual `.env` (Opsional)
```bash
cp .env.example .env
nano .env
```
Yang wajib diisi cukup satu:
```env
AGY_ROUTER_ADMIN_KEY=password-acak-panjang-anda
```
*(Opsional: `AGY_ROUTER_PORT=8094`, `AGY_ROUTER_HOST=127.0.0.1`, `AGY_ROUTER_PUBLIC_URL=https://router.domain.com`.)*

### 4. Login & Aktifkan Akun `agy`
1. Buka dashboard (`http://127.0.0.1:8094` atau lewat domain/tunnel) → login memakai `AGY_ROUTER_ADMIN_KEY`.
2. Masuk tab **Akun & Routing** → **Tambah Akun** → klik **Login**.
3. Buka link Google OAuth di browser (bisa langsung dari HP) → tempel kode / URL callback → **Verifikasi & Simpan**.
4. Aktifkan **1 akun utama** (mode eksklusif: menyalakan satu akun otomatis mematikan akun lain).

### 5. Buat API Key
1. Masuk tab **API Keys & Endpoint** → **Buat API Key**.
2. Salin key berawalan **`agyr-...`** (hanya tampil sekali; di server disimpan sebagai hash SHA-256).

### 6. (Opsional) Akses dari HP / Device Lain via Quick Tunnel
Di tab **API Keys & Endpoint** → kartu **Quick Tunnel (`trycloudflare.com`)** → klik **Aktifkan Quick Tunnel** untuk mendapat URL HTTPS sementara tanpa domain & tanpa port forwarding.  
*(Tunggu ~3–5 detik setelah URL muncul agar propagasi DNS Cloudflare selesai.)*

### 7. Pasang di R4xAssist / OpenAI SDK / Client Lain
- **Base URL (OpenAI-compatible):** `https://<domain-atau-trycloudflare>/v1` (atau `http://127.0.0.1:8094/v1`)
- **API Key:** `agyr-...`
- **Model:** tekan **Muat Model** (otomatis tarik dari `GET /v1/models`)
- **Anthropic Messages endpoint:** `https://<domain-atau-trycloudflare>/v1/messages`

---

## Ringkasan Endpoint

| Endpoint | Fungsi |
|---|---|
| `GET /health` | Cek status server |
| `GET /v1/models` | Daftar model tersedia (`Authorization: Bearer agyr-...`) |
| `POST /v1/chat/completions` | OpenAI-compatible (streaming SSE + `reasoning_content`) |
| `POST /v1/messages` | Anthropic-compatible |
| `GET /api/tunnel` | Status Quick Tunnel `trycloudflare.com` (admin) |
| `POST /api/tunnel/start` | Aktifkan Quick Tunnel (admin) |
| `POST /api/tunnel/stop` | Matikan Quick Tunnel (admin) |

## Catatan Keamanan & Fitur
- **Aman untuk Git:** folder `data/` (profil OAuth, hash API key, cache kuota, statistik) dan `.env` otomatis diabaikan `.gitignore`.
- **Tool host diblokir:** seluruh tool lokal child `agy` (file, bash, browser) dimatikan (`DENY_ALL_TOOLS`) agar request API dari luar tidak bisa mengakses server.
- **Admin terkunci:** semua endpoint `/api/*` dilindungi `AGY_ROUTER_ADMIN_KEY`, rate limit login, dan cookie `HttpOnly`.
- **Ekstraksi thinking:** membaca `PLANNER_RESPONSE.thinking` dari `transcript.jsonl` / `transcript_full.jsonl` dan meneruskannya sebagai `reasoning_content`.
