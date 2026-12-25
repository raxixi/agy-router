# Rencana Promosi & Integrasi AGY Router di R4xAssist

> **Status:** Dokumen strategi & spesifikasi (belum diterapkan ke `/root/agy-dive/` atau `/opt/agy-web/`).
> **Target dokumen:** Disetujui user terlebih dahulu sebelum menyentuh repo Android `raxixi/agy-dive`.
> **Konvensi produk:** 0 emoji (100% ikon vector Lucide stroke), tema Clean White `--md-*` + 6 tema AGY Web, copy Bahasa Indonesia ringkas dan jujur, tanpa pola manipulatif/spam.

---

## 1. Audit Kondisi R4xAssist Saat Ini

Audit dilakukan *read-only* terhadap `/root/agy-dive/` pada branch `main` (`HEAD` = `347b617`, working tree bersih).

### 1.1 Identitas & Riwayat Rilis Terkini

| Item | Nilai Terverifikasi |
|---|---|
| Nama app / Package | `R4xAssist` / `id.rapiuw.agydive` |
| Versi aktif | `v1.3.0` (`versionCode = 14`) — `app/build.gradle.kts:23-24` |
| Lisensi | `MITNC-1.0` |
| Repo & mirror update | `https://github.com/raxixi/agy-dive`, `https://rapiuw.ai.id/agydive-version.json` (`AppUpdater.kt:54-55`) |
| Jumlah ikon vector | **39** `ImageVector` stroke Lucide di `ui/theme/AgyIcons.kt` |
| Konfigurasi backup & trafik | `allowBackup="false"`, `usesCleartextTraffic="true"`, `launchMode="singleTop"` (`AndroidManifest.xml:27,33,38`) |

Tonggak commit yang menentukan arah selera produk:
- `55dedec` (`v0.8.0`): menambahkan deep link `agydive://pair`, `parsePairingInput()`, dan setup 2 langkah.
- `df7cba4` (`v0.9.0`): memperkenalkan mode mandiri `DirectAiClient.kt` + `LocalChatStore.kt`.
- `fb6430a` (`v1.0.0`): menetapkan **0 emoji — 100% ikon vector Lucide stroke**, 6 tema + Sistem, Brain & Search, multi-session concurrent streaming (`e3518bb` menambah `AgyIcons.Monitor`).
- `e8cfaba` (`v1.1.0`): rebrand menjadi **R4xAssist** dan menambah preset provider `9router`.
- `d3ad61d` (`v1.2.0`): ikon aplikasi R4xAssist baru, menghapus mode `AGY Web`, menambah HTTP 200 model fetcher (`DirectAiClient.fetchAvailableModels()`).
- `7e0d21e` (`v1.3.0`): picker blacklist aplikasi terpasang (`AppPickerDialog.kt`), polish UI/UX menyeluruh, dan **menghapus `<intent-filter>` `agydive://pair` dari `AndroidManifest.xml`**.
- `347b617` (`HEAD`): menghapus frasa `" · tanpa server / ADB / root"` dari footer `DetailsScreen.kt:1168`.

### 1.2 Audit File Kunci & Baris Kode

| File | Baris | Kondisi Aktual | Implikasi untuk `agy-router` |
|---|---|---|---|
| `app/build.gradle.kts` | `23-24` | `versionCode = 14`, `versionName = "1.3.0"` | Target MVP berikutnya: `v1.4.0` (`versionCode = 15`). |
| `app/src/main/AndroidManifest.xml` | `27, 33, 38, 41-48` | Tidak ada `<intent-filter>` `ACTION_VIEW` sama sekali; `allowBackup="false"`, `usesCleartextTraffic="true"`, `launchMode="singleTop"`. | Deep link `r4xassist://provider` belum aktif, tetapi `singleTop` & `allowBackup="false"` sudah siap. |
| `AppPrefs.kt` | `75-97` | Preset: `gemini`, `openrouter`, `openai`, `groq`, `9router` (default `http://127.0.0.1:20128/v1`, model `if/gpt-4o-mini`). | Tambah preset `agy-router` dengan default `http://127.0.0.1:8094/v1` dan API Key **wajib**. |
| `AppPrefs.kt` | `160-204` | Legacy `parsePairingInput()` masih mem-parse `agydive://`, JSON `{"url","token"}`, dan 2 baris `URL\nToken`. | Jangan hidupkan lagi `agydive://pair`; buat parser baru khusus `r4xassist://provider` + JSON/2-baris `url` & `key`. |
| `DirectAiClient.kt` | `40-75` | `presetModels()` sudah menangani `9router` dan `custom`; `User-Agent: R4xAssist/${BuildConfig.VERSION_NAME} (Android)` dikirim di semua request (`132, 167, 385, 541`). | Adopsi bisa dipantau dari log `User-Agent` di sisi `agy-router` tanpa analytics invasif di HP. |
| `DirectAiClient.kt` | `114, 226, 246-260` | `allowNoKey = normProvider == "9router" || normProvider == "custom"`. `VERSIONED_PATH_REGEX` (`42`) otomatis mendeteksi akhiran `/v1` dan mencoba `/v1/models` lalu `/models` (serta `/v1/chat/completions` lalu `/chat/completions`). | **Krusial:** `agy-router` **tidak boleh** masuk `allowNoKey` karena endpoint `/v1/*` selalu mewajibkan `Authorization: Bearer agyr-...`. |
| `DirectAiClient.kt` | `340-362, 555-619` | Error dikembalikan sebagai `RuntimeException("HTTP 429: ...")`; header HTTP respons SSE/JSON belum dibaca. | Perlu `DirectAiException(httpCode, message)` agar deteksi `429` akurat; pembacaan header `X-Agy-*` hanya untuk Fase v1.5.0. |
| `ui/SetupState.kt` | `44-63` | `directReady` & `connectionSummary` masih memakai `when`/`if` hardcoded `9router`/`custom`. | Perlu sumber kebenaran tunggal (`ProviderSpec` di `AppPrefs.kt`). |
| `ui/OnboardingScreen.kt` | `140-148, 220, 234-243, 319-327` | Wizard 2 langkah, 6 chip provider horizontal, HTTP 200 badge + pencarian model (>6 model). Tombol `"Tempel Key"` hanya menyalin teks mentah ke `apiKeyDraft`. Subtext baris `220`: `"tanpa server tambahan"`. | Tambah chip `"AGY Router"`, ubah `"Tempel Key"` menjadi Smart Paste eksplisit (on-tap), dan jaga subtext tetap akurat. |
| `ui/DetailsScreen.kt` | `263-1176` | Section `01 pembaruan`, `02 penyedia ai`, `03 brain & persona`, `04 keamanan & tampilan`, `05 tema tampilan`, `06 setup & izin`, `07 riwayat perintah`. Baris `429` menulis `"0 MB RAM server & tanpa polling"`. Tombol `"Tempel"` (`557-569`) hanya tempel teks mentah. Belum ada section `08`. Footer (`1168`): `"R4xAssist v1.3.0 · MITNC-1.0"`. | Koreksi kalimat baris `429` agar tetap jujur saat provider bertipe router self-hosted; tambah `SectionHeading("08", "ekosistem & tentang")`. |
| `ui/ChatScreen.kt` | `127-135, 857-889, 1602-1655` | `formatProviderDisplay()` menduplikasi daftar provider. Banner notice dismissible sudah tersedia (`857-889`). Pesan error tampil di kartu `"Gagal memproses"` (`1602-1655`). | Titik paling alami untuk contextual hint `429` yang tenang & dismissible. |
| `ui/SidebarDrawer.kt` | `71-80, 308-315, 720-738` | `sidebarProviderLabel()` menduplikasi daftar provider; badge provider tampil di header & footer drawer. | Unifikasi ke `AppPrefs.displayNameForProvider()`. |
| `MainActivity.kt` | `446-484, 512, 648-660` | `handleLaunchIntent()` belum menangani `Intent.ACTION_VIEW`; `allowNoKey` & `ready` diduplikasi lagi. | Tambah handler `r4xassist://provider` dengan dialog konfirmasi sebelum simpan. |
| `README.md` | `1-20` | Masih berjudul `# AgyDive`, masih memuat `"tanpa Meta Muse, tanpa ESP32, tanpa root, dan tanpa ADB"`, dan masih mengarahkan ke `AGY Web → Cloud → AgyDive`. | Wajib diperbarui agar tidak membingungkan user baru atau melanggar arah produk `v1.2+`. |
| `/root/agy-web-portfolio/index.html` | — | Belum ada referensi `R4xAssist` atau `agy-router` (hasil `grep`). | Peluang cross-promo ekosistem yang bersih. |

### 1.3 Celah Arsitektur yang Harus Ditutup Sebelum Promosi

1. **Duplikasi daftar provider di 8 lokasi** (`AppPrefs`, `DirectAiClient`, `SetupState`, `OnboardingScreen`, `DetailsScreen`, `ChatScreen`, `SidebarDrawer`, `MainActivity`). Menambah `"agy-router"` tanpa menyatukannya ke `ProviderSpec` rawan mismatch aturan `requiresApiKey`.
2. **Perbedaan semantik `agy-router` vs `9router`**: `9router` mengizinkan key kosong, sedangkan `agy-router` selalu mewajibkan API Key `agyr-...` untuk `/v1/*`.
3. **Klaim `"0 MB RAM server"` di `DetailsScreen.kt:429`**: Akurat untuk Gemini/OpenAI/Groq/OpenRouter, tetapi **tidak akurat** bila pengguna memilih `agy-router` atau `9router` yang berjalan di VPS/PC.
4. **Sisa legacy `AGY Web`** masih ada di file non-aktif (`ChatClient.kt`, `BridgeClient.kt`, `AgyLinkService.kt`, `Screenshotter.kt`). Biarkan non-aktif; promosi `agy-router` **bukan** menghidupkan kembali `AGY Web mode`.

---

## 2. Positioning & Value Proposition

### 2.1 Segmen Pengguna R4xAssist yang Cocok

1. **Pengguna API langsung (Gemini/OpenAI/Groq/OpenRouter) yang kena limit (`429`)** — ingin failover otomatis antar-akun tanpa ganti key manual di HP.
2. **Pengguna `agy` CLI di VPS/PC** — ingin memakai langganan/kuota `agy` dari HP dengan API key terpisah, batas RPM/token harian, dan kontrol akses.
3. **Pengguna `9router` / endpoint OpenAI-compatible** — ingin opsi router lokal ringan yang memakai binary `agy` resmi dengan UI kuota & statistik ala `agy-web`.

### 2.2 Empat Pilar Nilai (Jujur & Terverifikasi)

- **Berbasis CLI resmi (`agy`)**: seluruh listing model, cek kuota, dan inferensi berjalan lewat binary `/usr/local/bin/agy`, bukan menembak endpoint privat upstream.
- **Multi-akun & auto-failover**: dukung strategi `highest-quota`, `priority`, `round-robin`, dan `least-used` dengan cooldown otomatis saat akun kena `429`/error.
- **Pantau kuota & statistik ala `agy-web`**: sisa kuota %, waktu reset, pemakaian token, latency rata-rata/p95, dan log metadata per key/model/akun.
- **Standar OpenAI & Anthropic**: tinggal tempel Base URL + API key `agyr-...`; langsung kompatibel dengan HTTP 200 model fetcher `/v1/models` di R4xAssist.

### 2.3 Batasan Jujur (Apa yang *Bukan* AGY Router)

- **Bukan "tanpa server"**: `agy-router` dijalankan oleh pengguna sendiri di PC/VPS (default `127.0.0.1:8094` atau lewat reverse proxy/tunnel/Tailscale).
- **Bukan "AGY Web mode"**: R4xAssist tetap murni klien API mandiri; `agy-router` hanyalah salah satu provider OpenAI-compatible di samping Gemini, 9Router, OpenRouter, OpenAI, Groq, dan Custom.
- **Tidak wajib**: pengguna yang puas dengan Gemini/OpenAI/Groq tetap memperoleh pengalaman penuh tanpa pop-up, kunci fitur, atau penagihan tersembunyi.

### 2.4 Panduan Tone & Gaya Bahasa

- Bahasa Indonesia santai-profesional, kalimat pendek, langsung ke manfaat teknis.
- **0 emoji**, hanya ikon stroke `AgyIcons.*`.
- Tanpa hype/FOMO/dark pattern (`"GRATIS!"`, `"Wajib coba"`, `"Jangan lewatkan"`, tombol close tersembunyi).
- Konsisten dengan Clean White `--md-*` dan 6 tema gelap/pastel R4xAssist.

---

## 3. Touchpoint Promosi In-App & Ekosistem (Diurutkan Impact vs Effort)

| Rank | ID | Touchpoint | Impact | Effort | Fase | Ganggu user provider lain? |
|---|---|---|---|---|---|---|
| 1 | **T1** | Preset provider **AGY Router** di Onboarding & Pengaturan (chip ke-2, info 1 baris, HTTP 200 auto-fetch model) | Tinggi | Sangat Rendah | MVP `v1.4.0` | Tidak |
| 2 | **T2** | **Smart Paste** eksplisit (on-tap) di tombol `"Tempel Key"` / `"Tempel"` (JSON snippet, 2 baris URL+key, URI `r4xassist://provider`, deteksi prefix `agyr-`) | Tinggi | Rendah | MVP `v1.4.0` | Tidak (malah membantu semua provider) |
| 3 | **T3** | **1-Tap Setup / Deep Link** (`r4xassist://provider?preset=agy-router&url=...&key=...&model=...`) + dialog konfirmasi aman | Tinggi | Sedang | MVP `v1.4.0` | Tidak (hanya aktif saat user klik tautan) |
| 4 | **T4** | **Contextual hint saat `429` / rate limit / kuota habis** di provider lain (dismissible, cap 1x/30 hari + `"Jangan tampilkan lagi"`) | Sedang-Tinggi | Rendah | MVP `v1.4.0` | Minimal (hanya muncul saat error `429`) |
| 5 | **T5** | **Cross-promotion dua arah**: kartu `"Pakai di R4xAssist"` di dashboard `agy-router`, update `README.md` `raxixi/agy-dive`, dan copy `rapiuw.ai.id` | Sedang | Rendah | MVP `v1.4.0` | Tidak |
| 6 | **T6** | Kartu tenang **Ekosistem R4x** di `DetailsScreen` Section `08` (`ekosistem & tentang`) — berubah jadi kartu status jika sudah terhubung | Sedang | Rendah | MVP `v1.4.0` | Tidak (berada paling bawah Settings) |
| 7 | **T7** | Badge **akun / kuota / failover** ringan di chat header/info model saat provider aktif adalah `agy-router` (baca header respons opsional, 0 polling idle) | Sedang | Sedang | `v1.5.0` | Tidak (tersembunyi untuk provider lain) |

### Catatan Desain per Touchpoint

- **T1 (Preset Utama):** Urutan chip provider: `Gemini`, `AGY Router`, `9Router`, `OpenRouter`, `OpenAI`, `Groq`, `Custom`. `Gemini` tetap default pertama agar pengalaman instan API studio tetap terjaga; `AGY Router` duduk tepat di sampingnya sebagai opsi multi-akun. Default Base URL placeholder: `https://router.domain.com/v1` (fallback internal `http://127.0.0.1:8094/v1` bila field kosong? **Sebaiknya jangan diam-diam memakai `127.0.0.1`** — di HP, `127.0.0.1` merujuk ke HP itu sendiri, bukan VPS! Wajib isi Base URL secara eksplisit dengan contoh `http://100.x.x.x:8094/v1` atau `https://router.domain.com/v1`).
- **T2 (Smart Paste):** **Jangan pernah auto-read clipboard saat app dibuka** karena Android 12+ menampilkan toast sistem `"R4xAssist ditempel dari clipboard"` yang menurunkan kepercayaan user. Parsing hanya dijalankan saat user mengetuk tombol `"Tempel Key"` / `"Tempel"`.
- **T3 (Deep Link 1-Tap):** Wajib menampilkan `AlertDialog` konfirmasi sebelum menimpa provider/URL/API key aktif. Tampilkan host tujuan, apakah protokol `http://` atau `https://`, dan key tersamarkan (`agyr-****a1b2`). **Catatan keamanan:** bersihkan `intent.data = null` setelah diparsing, jangan log URL/key ke Logcat atau riwayat perintah `AgyAccessibilityService.traces`, dan ingatkan dashboard agar tidak menaruh URL berisi API key di tempat publik.
- **T4 (Contextual Hint `429`):** Tampil *inline* di bawah kartu error `"Gagal memproses"` di `ChatScreen.kt` (bukan modal blocking). Trigger hanya bila `httpCode == 429` atau pesan memuat `"resource_exhausted"` / `"rate limit"` / `"quota"` pada provider selain `agy-router` dan `9router`. Batas tampil: maks **1x per 30 hari** (`KEY_ROUTER_HINT_LAST_SHOWN_MS`), dan berhenti permanen jika user mengetuk `"Jangan tampilkan lagi"`.
- **T5 (Cross-Promotion Dua Arah):**
  - Di dashboard `agy-router` (Ringkasan & API Keys → Snippet `R4xAssist`): sediakan tombol **Salin JSON Smart Paste** (paling aman untuk dibagikan lintas tab/device) dan tombol **Buka di R4xAssist** (`r4xassist://provider?...`) yang hanya muncul ketika plaintext key sedang tampil satu kali (modal key baru) — **bukan** menyimpan plaintext key di server!
  - Di `README.md` `raxixi/agy-dive`: ganti total teks `AgyDive` lama menjadi dokumentasi R4xAssist + tabel provider yang menyertakan `AGY Router`.
  - Di `rapiuw.ai.id` (`/root/agy-web-portfolio/index.html`): tampilkan kartu ringkas pendamping Android (`R4xAssist`) dan tautan repo/docs `agy-router` jika nanti sudah dipublikasikan.
- **T6 (Kartu Ekosistem R4x di Settings `08`):** Diletakkan setelah `07 riwayat perintah`, tepat di atas pill footer `R4xAssist v1.4.0 · MITNC-1.0`. Gaya sama persis dengan `Module` lain (tanpa warna mencolok atau badge "HOT/NEW"). Jika user sudah aktif memakai `agy-router`, kartu berganti menjadi ringkasan host router + tautan `"Buka Dashboard"` (membuka origin URL tanpa `/v1`).
- **T7 (Indikator Kuota/Akun — Usulan v1.5.0):** Saat ini belum dijamin oleh backend `agy-router` — catat sebagai **usulan kontrak header opsional** untuk `router-api`:
  - `X-Agy-Account`: label pendek akun yang menangani request (bukan email sensitif/token).
  - `X-Agy-Quota-Pct`: angka bulat `0..100` sisa kuota bucket utama.
  - `X-Agy-Failover`: `"1"` jika request berpindah akun karena error/429.
  - Dibaca pasif dari respons `/v1/chat/completions` yang memang sedang berjalan (**0 request tambahan, 0 polling idle, 0 RAM background**).

---

## 4. Copywriting Siap Pakai (Bahasa Indonesia, 0 Emoji)

### T1 — Preset Provider `AGY Router` (Onboarding & Settings)
- **Label chip:** `AGY Router`
- **Hint 1 baris (Onboarding & Settings):** `Multi-akun lewat binary agy resmi dengan auto-failover & pantau kuota. Wajib isi Base URL & key agyr-.`
- **Label Base URL:** `Base URL AGY Router`
- **Placeholder Base URL:** `https://router.domain.com/v1 atau http://100.x.x.x:8094/v1`
- **Label API Key:** `API Key AGY Router (agyr-...)`
- **Placeholder API Key:** `agyr-...`
- **Status kosong/belum lengkap:** `Isi Base URL dan API Key agyr- untuk memuat daftar model.`
- **Info ringkas baris `429` `DetailsScreen.kt` (revisi jujur):** `Terhubung langsung dari HP ke API AI pilihanmu — tanpa polling background.`

### T2 — Smart Paste (On-Tap)
- **Label tombol (Onboarding):** `Tempel` (mengganti `"Tempel Key"` agar jelas bisa menempel key saja maupun konfigurasi JSON/URL)
- **Label tombol (Settings):** `Tempel`
- **Feedback sukses JSON / 2-baris / URI:** `Konfigurasi AGY Router terdeteksi (host: {host}). Periksa lalu ketuk Simpan.`
- **Feedback sukses key `agyr-` tunggal:** `API Key AGY Router terdeteksi. Pastikan Base URL sudah sesuai.`
- **Feedback tidak dikenali (fallback normal):** `Teks ditempel ke kolom API Key.`

### T3 — Dialog Konfirmasi Deep Link (`r4xassist://provider`)
- **Headline:** `Terapkan konfigurasi provider?`
- **Subtext (HTTPS):** `Tautan ini akan mengganti penyedia aktif ke AGY Router ({host}) dengan key {maskedKey} dan memuat daftar model.`
- **Peringatan tambahan (HTTP non-loopback/private):** `Alamat memakai http:// tanpa enkripsi. Gunakan hanya di jaringan pribadi (LAN/Tailscale).`
- **Tombol utama:** `Terapkan & Muat Model`
- **Tombol batal:** `Batal`
- **Notice sukses:** `AGY Router tersimpan ({host}).`
- **Notice error validasi:** `Tautan konfigurasi tidak valid atau Base URL tidak didukung.`

### T4 — Contextual Hint Saat `429` / Kuota Habis
- **Headline:** `Batas kuota tercapai`
- **Subtext:** `Pakai banyak akun dengan auto-failover lewat AGY Router. Cukup tempel Base URL dan API key agyr-.`
- **Tombol utama:** `Atur AGY Router`
- **Tombol sekunder (tutup sementara):** `Nanti`
- **Dismiss permanen:** `Jangan tampilkan lagi`

### T5 — Cross-Promotion Dua Arah
- **Dashboard AGY Router — Kartu "Pakai di R4xAssist":**
  - **Headline:** `Pakai di R4xAssist`
  - **Subtext:** `Hubungkan aplikasi Android R4xAssist ke router ini dengan API key agyr-. Gunakan Smart Paste atau buka tautan konfigurasi di HP.`
  - **Tombol 1:** `Salin Konfigurasi` (menyalin JSON Smart Paste)
  - **Tombol 2:** `Buka di R4xAssist` (aktif hanya saat plaintext key tampil sekali di modal pembuatan key)
  - **Catatan keamanan:** `Jangan bagikan tautan atau JSON yang berisi API key aktif.`
- **README `raxixi/agy-dive` (cuplikan intro):**
  - **Headline:** `# R4xAssist`
  - **Subtext:** `Asisten AI & kontrol layar Android (AccessibilityService) dengan UI Clean White + 6 tema. Mendukung Gemini, AGY Router, 9Router, OpenRouter, OpenAI, Groq, dan endpoint OpenAI-compatible lain.`
  - **Bagian AGY Router:** `Menjalankan agy CLI di VPS/PC? Arahkan R4xAssist ke endpoint AGY Router (/v1) untuk routing multi-akun, auto-failover, dan pantau kuota dari satu dashboard.`
- **`rapiuw.ai.id` (blok ekosistem):**
  - **Headline:** `R4xAssist + AGY Router`
  - **Subtext:** `Klien Android mandiri dengan preset AGY Router untuk akses multi-akun resmi, batas RPM/token per API key, dan pemantauan kuota.`
  - **Tombol:** `Unduh APK` / `Dokumentasi`

### T6 — Section `08 ekosistem & tentang` di `DetailsScreen.kt`
- **Keadaan belum memakai AGY Router:**
  - **Headline:** `AGY Router (Opsional)`
  - **Subtext:** `Gateway OpenAI-compatible berbasis binary agy resmi. Cocok jika ingin multi-akun, auto-failover, dan pantau kuota dari VPS/PC sendiri.`
  - **Tombol utama:** `Gunakan Preset` (berpindah ke preset `agy-router` di section `02` & scroll/fokus ke field Base URL)
  - **Tombol sekunder / dismiss:** Tidak perlu tombol dismiss karena kartu pasif di bagian bawah Pengaturan.
- **Keadaan sudah memakai AGY Router:**
  - **Headline:** `Terhubung ke AGY Router`
  - **Subtext:** `{host} · Kelola akun, API key, dan statistik pemakaian dari dashboard web.`
  - **Tombol utama:** `Buka Dashboard` (membuka origin URL tanpa `/v1` di browser)

### T7 — Badge Akun / Kuota / Failover (Opsional v1.5.0)
- **Pill model (normal):** `{model} · {account} {quotaPct}%` (hanya jika header tersedia; bila tidak, tetap tampilkan `{model}` saja)
- **Label failover halus (1 baris di atas footer pesan):** `Dialihkan ke {account} karena batas kuota akun sebelumnya.`
- **Tombol manual di Pengaturan:** `Cek Status Router` (memanggil `/v1/models` on-tap, tidak pernah polling otomatis).

### Do / Don't Copy

| Boleh | Dilarang |
|---|---|
| `Multi-akun lewat binary agy resmi dengan auto-failover.` | `Unlimited gratis tanpa batas!` |
| `Isi Base URL router self-hosted (VPS/PC) dan key agyr-.` | `Tanpa server / ADB / root.` |
| `Terhubung langsung dari HP ke API AI pilihanmu — tanpa polling background.` | `0 MB RAM server` (untuk konteks AGY Router) |
| Ikon vector `AgyIcons.KeyRound`, `AgyIcons.Zap`, `AgyIcons.ExternalLink` | Emoji apa pun di teks/tombol/label |
| `AGY Router (Opsional)` di section `08` | Menghidupkan kembali `AGY Web mode` / tab pairing lama |

---

## 5. Spesifikasi Perubahan Kode (Rencana — Belum Diterapkan)

### 5.1 Kontrak Bersama Smart Paste & Deep Link (`v1`)

Format JSON yang disalin oleh tombol **"Salin Konfigurasi"** di dashboard `agy-router` (dan di-parse oleh T2 di R4xAssist):

```json
{
  "v": 1,
  "type": "r4xassist-provider",
  "preset": "agy-router",
  "url": "https://router.example.com/v1",
  "key": "agyr-xxxxxxxxxxxxxxxx",
  "model": "gemini-2.5-flash",
  "label": "Router VPS Utama"
}
```

Format deep link `r4xassist://provider` (T3):

```text
r4xassist://provider?preset=agy-router&url=https%3A%2F%2Frouter.example.com%2Fv1&key=agyr-xxxxxxxxxxxxxxxx&model=gemini-2.5-flash
```

Fallback tambahan yang diterima `parseProviderConfigInput()`:
- Format 2 baris: baris 1 URL (`http://` atau `https://`), baris 2 API key (`agyr-...` atau `sk-...`).
- Key tunggal berawalan `agyr-` (panjang >= 16, tanpa spasi) — otomatis menyarankan preset `agy-router` tanpa menimpa Base URL yang sudah diisi.

> **Keamanan URI:** Gunakan skema `r4xassist://provider` (bukan `https://` yang bisa tercatat di log proxy server saat halaman dibuka). Untuk browser lokal dashboard, tombol **"Buka di R4xAssist"** membangun URI di memori JS klien dari key satu-kali-tampil — server tidak pernah mengirim plaintext key kembali lewat URL atau log.

### 5.2 `app/src/main/java/id/rapiuw/agydive/AppPrefs.kt`

- Tambah `ProviderSpec` & registry `PROVIDERS` (sumber tunggal untuk 8 file yang sebelumnya duplikasi) + helper `providerSpec(id)`, `displayNameForProvider(id)`.
- Tambah konstanta prefs untuk frequency-cap hint `429`:
  - `KEY_ROUTER_HINT_DISMISSED = "router_hint_dismissed"`
  - `KEY_ROUTER_HINT_LAST_SHOWN_MS = "router_hint_last_shown_ms"`
- Tambah `data class ParsedProviderConfig(val provider: String, val baseUrl: String, val apiKey: String, val model: String, val label: String)`.
- Tambah `fun parseProviderConfigInput(raw: String): ParsedProviderConfig?` (JSON `type == "r4xassist-provider"`, URI `r4xassist://provider`, 2 baris `URL\nKEY`, dan deteksi prefix `agyr-`). Validasi skema URL hanya `http` / `https` dan wajib punya `host` non-kosong.

```kotlin
data class ProviderSpec(
    val id: String,
    val label: String,
    val defaultModel: String,
    val defaultBaseUrl: String,
    val requiresBaseUrl: Boolean,
    val requiresApiKey: Boolean,
    val hint: String,
    val urlLabel: String = "Base URL (OpenAI-Compatible)",
    val urlPlaceholder: String = "https://api.example.com/v1",
    val keyPlaceholder: String = "sk-...",
)

val PROVIDERS: List<ProviderSpec> = listOf(
    ProviderSpec("gemini", "Gemini", "gemini-2.5-flash", "https://generativelanguage.googleapis.com", false, true, "Google AI Studio · buat key di aistudio.google.com", keyPlaceholder = "AIza..."),
    ProviderSpec("agy-router", "AGY Router", "gemini-2.5-flash", "", true, true, "Multi-akun lewat binary agy resmi dengan auto-failover & pantau kuota. Wajib isi Base URL & key agyr-.", "Base URL AGY Router", "https://router.domain.com/v1", "agyr-..."),
    ProviderSpec("9router", "9Router", "if/gpt-4o-mini", "http://127.0.0.1:20128/v1", true, false, "Endpoint lokal/tunnel 9Router · API Key opsional", "Base URL 9Router", "https://9router.domain.com/v1", "sk-..."),
    ProviderSpec("openrouter", "OpenRouter", "google/gemini-2.5-flash", "https://openrouter.ai/api/v1", false, true, "Multi-model gateway · format vendor/model"),
    ProviderSpec("openai", "OpenAI", "gpt-4o-mini", "https://api.openai.com/v1", false, true, "API resmi OpenAI (gpt-4o-mini, o4-mini, dll.)"),
    ProviderSpec("groq", "Groq", "llama-3.3-70b-versatile", "https://api.groq.com/openai/v1", false, true, "Inferensi cepat Llama, Qwen, dan Mixtral"),
    ProviderSpec("custom", "Custom", "gpt-4o-mini", "https://api.openai.com/v1", true, false, "Endpoint OpenAI-compatible apa saja (Ollama, vLLM, dll.)"),
)

fun providerSpec(id: String): ProviderSpec =
    PROVIDERS.firstOrNull { it.id == id.trim().lowercase() } ?: PROVIDERS.last()
```

### 5.3 `app/src/main/AndroidManifest.xml` (setelah baris `44`)

Tambahkan `<intent-filter>` baru **khusus** `r4xassist://provider` (jangan menghidupkan `agydive://pair`):

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="r4xassist" android:host="provider" />
</intent-filter>
```

### 5.4 `app/src/main/java/id/rapiuw/agydive/DirectAiClient.kt`

- **Baris `40-75` (`presetModels`):** tambah cabang `"agy-router"` dengan model umum (mis. `gemini-2.5-flash`, `gemini-2.5-pro`, `claude-sonnet-4-5`) sebagai fallback sebelum HTTP 200 `/v1/models` selesai dimuat; tetap utamakan hasil live dari server.
- **Baris `299-307` (`parseModelsJson`):** saat ini membaca `displayName`, `display_name`, atau `name`, **belum** membaca field `label` yang dikembalikan `GET /v1/models` milik `agy-router` (`{ id, object, created, owned_by, label }`). Tambahkan `.ifBlank { item.optString("label", "") }` agar nama model tampil rapi.
- **Baris `114` & `226`:** ganti `val allowNoKey = normProvider == "9router" || normProvider == "custom"` menjadi:
  ```kotlin
  val spec = AppPrefs.providerSpec(normProvider)
  if (spec.requiresBaseUrl && cleanBaseInput.isBlank()) {
      throw RuntimeException("Isi Base URL terlebih dahulu.")
  }
  if (spec.requiresApiKey && cleanKey.isBlank()) {
      throw RuntimeException("Isi API Key terlebih dahulu.")
  }
  ```
- **Baris `340-362`:** kenalkan `class DirectAiException(val httpCode: Int, message: String) : RuntimeException(message)` dan lempar itu saat `code !in 200..299` agar `MainActivity` & `ChatScreen` bisa mendeteksi `429` secara deterministik (bukan regex rapuh).
- **Fase v1.5.0 — baris `555-619` (`streamOpenAiCompat`):** baca header opsional `conn.getHeaderField("X-Agy-Account")`, `X-Agy-Quota-Pct`, `X-Agy-Failover` hanya bila `normProvider == "agy-router"`, teruskan lewat callback opsional `onRouterMeta: (RouterMeta) -> Unit = {}`.

### 5.5 `app/src/main/java/id/rapiuw/agydive/ui/SetupState.kt`

- **Baris `44-63`:** ganti `directReady` dan `connectionSummary`:
  ```kotlin
  val directReady: Boolean
      get() {
          val spec = AppPrefs.providerSpec(directProvider)
          val baseOk = !spec.requiresBaseUrl || directBaseUrl.isNotBlank()
          val keyOk = !spec.requiresApiKey || directApiKey.isNotBlank()
          return baseOk && keyOk
      }
  val connectionSummary: String get() = AppPrefs.providerSpec(directProvider).label
  ```

### 5.6 `app/src/main/java/id/rapiuw/agydive/ui/OnboardingScreen.kt`

- **Baris `140-148` & `234-243`:** ambil chip, hint, placeholder, dan status wajib key/URL dari `AppPrefs.PROVIDERS` & `AppPrefs.providerSpec(provider)`.
- **Baris `220`:** ubah `"Terhubung langsung ke penyedia AI pilihanmu tanpa server tambahan."` menjadi `"Terhubung langsung ke penyedia AI pilihanmu dengan riwayat chat tersimpan lokal."` agar tetap akurat saat user memilih `AGY Router` atau `9Router`.
- **Baris `319-327` (`"Tempel Key"`):** ganti label menjadi `"Tempel"` dan panggil `AppPrefs.parseProviderConfigInput(raw)`:
  - Jika hasil memiliki `provider`, `baseUrl`, `apiKey`, atau `model` -> isi semua field draft + tampilkan badge status inline singkat (belum auto-save sebelum user menekan `"Simpan & Lanjut"`).
- **Baris `536` (`readyDirect`):** gunakan validasi `spec.requiresBaseUrl` & `spec.requiresApiKey`.

### 5.7 `app/src/main/java/id/rapiuw/agydive/ui/DetailsScreen.kt`

- **Baris `429`:** ganti `"0 MB RAM server & tanpa polling"` menjadi `"Terhubung langsung dari HP ke API AI pilihanmu — tanpa polling background."`.
- **Baris `452-538`:** render chip dari `AppPrefs.PROVIDERS`, tampilkan field Base URL bila `spec.requiresBaseUrl`, dan sesuaikan label API Key (wajib vs opsional) berdasarkan `spec.requiresApiKey`.
- **Baris `557-569` (`"Tempel"`):** gunakan `AppPrefs.parseProviderConfigInput(raw)` (Smart Paste eksplisit, on-tap) dengan pesan inline di banner `fetchModelStatus` (tidak auto-save sebelum user klik `"Simpan"`).
- **Setelah baris `1164` (sebelum footer `1167`):** tambah `SectionHeading("08", "ekosistem & tentang")` dengan satu `Module` tenang (T6):
  - Bila `state.directProvider != "agy-router"`: kartu `"AGY Router (Opsional)"` + tombol `"Gunakan Preset"` yang mengeset `providerDraft = "agy-router"`, `directSavedHint = false`, dan menampilkan field Base URL & key.
  - Bila `state.directProvider == "agy-router"`: tampilkan origin host + tombol `"Buka Dashboard"` (`Intent.ACTION_VIEW` ke `http(s)://<host>[:port]` tanpa `/v1`).
- **Baris `1168`:** pertahankan footer persis `"R4xAssist v${BuildConfig.VERSION_NAME} · MITNC-1.0"`.

### 5.8 `app/src/main/java/id/rapiuw/agydive/ui/ChatScreen.kt`

- **Baris `127-135`:** hapus `formatProviderDisplay()`, ganti dengan `AppPrefs.providerSpec(diveState.directProvider).label`.
- **Data class `ChatUiState` (`109-125`):** tambah `val showRouterHint: Boolean = false` (atau `val errorHttpCode: Int = 0` di `ChatMessage` — lebih bersih menyimpan flag transient `showRouterHint` di `ChatUiState` agar tidak ikut tersimpan ke JSON riwayat lokal).
- **Baris `857-889` / di bawah kartu error (`1602-1655`):** tampilkan `ContextualRouterHintCard` (T4) bila `chatState.showRouterHint && diveState.directProvider != "agy-router" && diveState.directProvider != "9router"`:
  - Border tipis `palette.outline`, background `palette.surfLow`, ikon `AgyIcons.KeyRound` (0 emoji).
  - Tombol `"Atur AGY Router"` (buka `DetailsScreen` dengan preselect `agy-router`), `"Nanti"` (tutup sementara), dan `"Jangan tampilkan lagi"` (simpan `KEY_ROUTER_HINT_DISMISSED = true`).
- **Fase v1.5.0:** bila `chatState.activeRouterMeta` tidak null dan `diveState.directProvider == "agy-router"`, tampilkan info akun & sisa kuota di baris chip model (empty-state & top header) + catatan 1 baris di bawah nama `R4xAssist` bila `failover == true`.

### 5.9 `app/src/main/java/id/rapiuw/agydive/ui/SidebarDrawer.kt`

- **Baris `71-80`:** hapus `sidebarProviderLabel()`, gunakan `AppPrefs.providerSpec(diveState.directProvider).label`.

### 5.10 `app/src/main/java/id/rapiuw/agydive/MainActivity.kt`

- **Baris `446-484` (`handleLaunchIntent`):** tangani `Intent.ACTION_VIEW` dengan `data.scheme == "r4xassist"` & `data.host == "provider"`:
  ```kotlin
  if (intent?.action == Intent.ACTION_VIEW &&
      intent.data?.scheme.equals("r4xassist", ignoreCase = true) &&
      intent.data?.host.equals("provider", ignoreCase = true)
  ) {
      val parsed = AppPrefs.parseProviderConfigInput(intent.data.toString())
      intent.data = null // cegah re-trigger saat rotasi/recreate
      if (parsed != null) {
          pendingProviderImport = parsed
          showOnboarding = false
          activeTab = AppSection.DETAIL
      }
  }
  ```
- Tambah `AlertDialog` konfirmasi untuk `pendingProviderImport`:
  - Mask key (`maskKey()` — mis. `agyr-****a1b2`).
  - Deteksi `isCleartextPublicHost(parsed.baseUrl)` — beri peringatan bila `http://` dipakai di luar `127.0.0.1`, `localhost`, RFC1918 (`10.*`, `172.16-31.*`, `192.168.*`), atau Tailscale CGNAT (`100.64.0.0/10`).
  - Simpan lewat `saveDirectConfig(...)` **hanya** saat user menekan `"Terapkan & Muat Model"`.
- **Baris `512` & `648-660`:** ganti `allowNoKey` & `ready` dengan `AppPrefs.providerSpec(provider)`.
- **Baris `729-747` (`onFailure` di `sendDirectChatMessage`):** cek `(err as? DirectAiException)?.httpCode == 429` (atau kata kunci fallback `"rate limit"`, `"resource_exhausted"`, `"quota exceeded"`). Jika cocok, `!AppPrefs.routerHintDismissed(this)`, `provider !in setOf("agy-router", "9router")`, dan selisih waktu sejak `KEY_ROUTER_HINT_LAST_SHOWN_MS` >= 30 hari, set `KEY_ROUTER_HINT_LAST_SHOWN_MS = now` & `chatState = chatState.copy(showRouterHint = true)`.

### 5.11 `app/src/main/java/id/rapiuw/agydive/ui/theme/AgyIcons.kt`

Tidak wajib menambah ikon baru untuk MVP (semua kebutuhan sudah tertutup oleh 39 ikon saat ini: `KeyRound`, `Zap`, `ExternalLink`, `Shield`, `SlidersHorizontal`, `Copy`, `CheckCircle`, `AlertCircle`). Jika di `v1.5.0` dibutuhkan ikon khusus routing/kuota, tambahkan `Route` atau `Gauge` (24x24, `strokeLineWidth = 1.9f`, `StrokeCap.Round`).

### 5.12 File Eksternal (Cross-Promotion)

- `/root/agy-dive/README.md`: perbarui dari `AgyDive` menjadi `R4xAssist`, hapus `"tanpa Meta Muse, tanpa ESP32, tanpa root, dan tanpa ADB"` serta panduan `AGY Web → Cloud → AgyDive`, lalu cantumkan bagian singkat **Provider yang Didukung** termasuk `AGY Router`.
- `/opt/agy-router/src/server.js` & `/opt/agy-router/public/` (kontrak `#7`): endpoint `GET /api/snippets?baseUrl=` menyediakan `snippets.r4xassist` dan `POST /api/keys` mengembalikan `secret: "agyr-..."` satu kali. Pastikan kartu **"Pakai di R4xAssist"** dan tab snippet **R4xAssist** mengeluarkan JSON v1 yang identik dengan bagian 5.1 dan tombol `r4xassist://provider?...` hanya muncul pada modal reveal `secret` baru.
- `/root/agy-web-portfolio/index.html` (`rapiuw.ai.id`): tambahkan kartu opsional `R4xAssist` & `AGY Router` dengan gaya Clean White `--md-*` yang sama (0 emoji).

---

## 6. Rencana Fase Rollout

### Fase 1 — MVP `v1.4.0` (`versionCode = 15`)
1. Unifikasi `ProviderSpec` di `AppPrefs.kt` + `SetupState.kt` + `DirectAiClient.kt` + `MainActivity.kt` + `SidebarDrawer.kt` + `ChatScreen.kt`.
2. **T1**: preset `AGY Router` di Onboarding & Pengaturan (wajib Base URL + API key `agyr-`).
3. **T2**: Smart Paste on-tap di Onboarding & Pengaturan.
4. **T3**: `<intent-filter>` `r4xassist://provider` + dialog konfirmasi aman (masked key, cek `http://`, clear `intent.data`).
5. **T4**: `DirectAiException(httpCode, message)` + contextual hint `429` dismissible dengan cap 1x/30 hari.
6. **T6**: Section `08 ekosistem & tentang` di `DetailsScreen.kt` + perbaikan kalimat `DetailsScreen.kt:429` & `OnboardingScreen.kt:220`.
7. **T5**: Update `README.md` `raxixi/agy-dive` + sinkronkan JSON Smart Paste dengan dashboard `agy-router` (+ opsional update `rapiuw.ai.id`).

### Fase 2 — Observability Ringan `v1.5.0` (`versionCode = 16`)
1. **T7**: Dukungan opsional header respons `X-Agy-Account`, `X-Agy-Quota-Pct`, `X-Agy-Failover` di backend `agy-router` & UI R4xAssist (tanpa polling idle).
2. Tombol manual `"Cek Status Router"` di section `08` (on-demand hit `/v1/models`).
3. Evaluasi pembersihan file legacy non-aktif (`ChatClient.kt`, `BridgeClient.kt`) bila user memang tidak lagi membutuhkan referensi kode lama.

---

## 7. Metrik Sukses (Zero-Telemetry di HP)

R4xAssist tidak menyertakan SDK analytics pihak ketiga. Semua pengukuran dilakukan secara etis dari sisi server `agy-router` yang memang dimiliki user sendiri:

| Metrik | Sumber Pengukuran | Target Awal (30 hari pasca `v1.4.0`) |
|---|---|---|
| Request dari R4xAssist | Log `User-Agent: R4xAssist/*` di `agy-router` (sudah dikirim `DirectAiClient.kt:132,167,385,541`) | > 0 sesi aktif terverifikasi dari HP |
| Tingkat error HTTP `401`/`404` setup awal | Log request `/v1/models` & `/v1/chat/completions` di `agy-router` | < 10% (menandakan preset & Smart Paste bekerja mulus) |
| Keberhasilan auto-failover ke mobile | Statistik failover `agy-router` untuk request `User-Agent: R4xAssist/*` | Request tetap sukses `200` saat 1 akun kena `429` |
| Kebersihan UX & kepuasan user | Feedback langsung user (nol keluhan spam hint / popup) | 0 laporan gangguan dari pengguna provider non-AGY-Router |

---

## 8. Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
|---|---|---|
| Kebocoran API key lewat deep link / log / riwayat browser | Tinggi | Jangan simpan plaintext key di server untuk link; tampilkan tombol deep link hanya saat modal key baru dibuat; bersihkan `intent.data = null`; jangan tulis key ke Logcat/`traces`; mask key di dialog konfirmasi. |
| Pembajakan konfigurasi via tautan `r4xassist://provider` berbahaya | Tinggi | Wajibkan `AlertDialog` konfirmasi eksplisit (tidak pernah auto-save/auto-overwrite); tampilkan host tujuan secara jelas; tolak skema selain `http`/`https`. |
| Pengiriman key lewat `http://` di internet publik | Tinggi | Deteksi host di luar loopback/LAN/Tailscale (`100.64.0.0/10`); tampilkan peringatan tegas di dialog konfirmasi dan sarankan HTTPS/tunnel. |
| Toast privasi Android 12+ akibat auto-read clipboard | Sedang | Smart Paste **hanya** berjalan saat user mengetuk tombol `"Tempel"`. |
| Kesan spam / memaksa bagi pengguna Gemini/OpenAI/Groq | Sedang | Preset non-default, hint `429` dibatasi maks 1x/30 hari + `"Jangan tampilkan lagi"`, kartu `08` pasif di bagian bawah Settings. |
| Salah paham `"127.0.0.1:8094"` di HP | Sedang | Jangan isi default Base URL otomatis ke `127.0.0.1`; tampilkan placeholder `https://router.domain.com/v1` + contoh Tailscale `http://100.x.x.x:8094/v1`. |
| Melanggar identitas visual & aturan copy | Sedang | Checklist review PR wajib memverifikasi: 0 emoji, 100% `AgyIcons`, tidak ada frasa `"tanpa server / ADB / root"`, tidak ada klaim `"0 MB RAM server"` pada konteks router, dan tidak menghidupkan `AGY Web mode`. |
| Model default `agy-router` tidak ada di instance tertentu | Rendah | Langsung dorong user menekan `"Muat Model"` (`/v1/models` HTTP 200 fetcher sudah siap); fallback preset hanya label awal. |

---

## 9. Checklist Persetujuan Sebelum Implementasi

- [ ] Setuju urutan chip provider: `Gemini`, `AGY Router`, `9Router`, `OpenRouter`, `OpenAI`, `Groq`, `Custom`?
- [ ] Setuju skema deep link `r4xassist://provider` (menggantikan `agydive://pair` yang sudah dihapus di `v1.3.0`)?
- [ ] Setuju batas frekuensi contextual hint `429`: maks 1x/30 hari + `"Jangan tampilkan lagi"`?
- [ ] Setuju kontrak header opsional v1.5.0 (`X-Agy-Account`, `X-Agy-Quota-Pct`, `X-Agy-Failover`) atau cukup MVP v1.4.0 dulu?
- [ ] Setuju perombakan `/root/agy-dive/README.md` dan koreksi kalimat `DetailsScreen.kt:429` + `OnboardingScreen.kt:220`?
