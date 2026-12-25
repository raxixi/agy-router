# AGY Router

Gateway API **OpenAI-compatible** (`/v1/chat/completions`, `/v1/models`) & **Anthropic-compatible** (`/v1/messages`) di atas **Google Antigravity CLI (`agy`)**, lengkap dengan dashboard web mobile-friendly, multi-akun terisolasi, dan **Cloudflare Quick Tunnel (`trycloudflare.com`)**.

## Setup Cepat (3 Langkah)

1. **Siapkan config**
   ```bash
   cp .env.example .env
   # Edit AGY_ROUTER_ADMIN_KEY dengan password/key acak Anda
   ```

2. **Jalankan server**
   ```bash
   npm start
   ```
   Dashboard terbuka di `http://127.0.0.1:8094`.

3. **Pakai di HP / R4xAssist / SDK**
   - Login dashboard memakai `AGY_ROUTER_ADMIN_KEY`.
   - Buka tab **Akun & Routing** → aktifkan akun `agy` (bisa login Google OAuth langsung dari browser HP).
   - Buka tab **API Keys & Endpoint** → **Buat API Key** (`agyr-...`).
   - Opsional: klik **Aktifkan Quick Tunnel** untuk mendapat URL publik `https://*.trycloudflare.com` tanpa domain atau port forwarding.

## Endpoint Utama

| Endpoint | Fungsi |
|---|---|
| `GET /health` | Cek status server |
| `GET /v1/models` | Daftar model tersedia (`Authorization: Bearer agyr-...`) |
| `POST /v1/chat/completions` | OpenAI-compatible (streaming SSE & `reasoning_content`) |
| `POST /v1/messages` | Anthropic-compatible |
| `GET/POST /api/tunnel/*` | Kontrol Quick Tunnel `trycloudflare.com` |

## Contoh Pakai (R4xAssist / OpenAI SDK)

- **Base URL:** `http://127.0.0.1:8094/v1` (atau `https://<subdomain>.trycloudflare.com/v1`)
- **API Key:** `agyr-...`

## Menjalankan sebagai Service (systemd)

```bash
sudo cp agy-router.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agy-router.service
```

## Keamanan

- Folder `data/` (profil OAuth, hash API key, cache kuota, statistik) & `.env` diabaikan Git (`.gitignore`).
- Seluruh tool lokal `agy` child diblokir (`DENY_ALL_TOOLS`) agar API eksternal tidak bisa mengakses file/shell host.
- Admin `/api/*` terkunci `AGY_ROUTER_ADMIN_KEY` dengan rate limit login & cookie `HttpOnly`.
