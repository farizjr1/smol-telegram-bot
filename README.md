# smol-telegram-bot

Bot Telegram untuk memantau dan mengendalikan api-server MyPortofolio yang
berjalan di [smol machines](https://smolmachines.com). Bot berjalan langsung
di machine yang sama dengan API-nya, satu file Node.js tanpa dependensi
tambahan, memakai long polling (tidak butuh webhook/domain).

## Fitur

- **Watchdog otomatis** — tiap 60 detik mengecek healthz API lokal. Kalau
  gagal 3x berturut-turut, API dihidupkan ulang dan kamu dikabari lewat
  Telegram, termasuk kabar saat API pulih.
- **Perintah kendali** dari Telegram (hanya user ID yang diizinkan):
  - `/status` — uptime, load, RAM, disk, proses API, hasil healthz
  - `/health` — cek healthz lokal dan publik
  - `/restart` — restart api-server (menghidupkan supervisor kalau mati)
  - `/logs [n|file]` — log API terakhir (secret disensor); `file` mengirim
    500 baris terakhir sebagai dokumen `.txt`
  - `/update` — cek commit terpasang vs `origin/main` (read-only)
  - `/teneo status|start|stop|logs` — kontrol Teneo Beacon CLI resmi
    (`/workspace/teneo/`, supervisor `run-teneo.sh`, flag `enabled`).
    Pairing: jalankan `/teneo start`, ambil link `hub.teneo.pro/pair?code=...`
    terbaru dari `/teneo logs` (kode berlaku 300 detik), buka sambil login
    di Expedition Hub dan konfirmasi. Hanya satu Beacon per IP yang earning;
    IP datacenter belum tentu earning.
  - `/help` — daftar perintah
- **Aman secara bawaan** — hanya satu user ID Telegram yang dilayani,
  pengguna lain diabaikan diam-diam. Tidak ada eksekusi perintah shell bebas,
  dan bot token tidak pernah ditulis ke log.

## Cara mengaktifkan

1. Di Telegram, chat **@BotFather** → `/newbot` → ikuti petunjuknya sampai
   dapat **bot token**. Token ini secret, jangan kirim lewat chat ke siapa pun.
2. Salin file bot ke machine, lalu buat file konfigurasi dari contoh:
   ```bash
   cp .env.example .env
   # isi TELEGRAM_BOT_TOKEN di .env
   chmod 600 .env
   setsid nohup ./run-bot.sh >/dev/null 2>&1 < /dev/null &
   ```
3. Chat bot barumu di Telegram, kirim `/start`. Bot membalas user ID kamu
   (mode pairing, perintah lain masih ditolak).
4. Isi `TELEGRAM_ALLOWED_USER_ID` di `.env` dengan ID itu, lalu restart bot:
   ```bash
   pkill -f 'telegram-bot/bot[.]mjs'
   ```
   Supervisor `run-bot.sh` menyalakan bot lagi dalam 30 detik, sekarang
   terkunci hanya untuk ID kamu.
5. Tes `/status` dan `/health` dari Telegram.

## Konfigurasi

Semua konfigurasi lewat file `.env` (lihat `.env.example`):

| Variabel | Keterangan |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token dari @BotFather (wajib, secret) |
| `TELEGRAM_ALLOWED_USER_ID` | User ID Telegram yang boleh memberi perintah |
| `SMOL_API_KEY` | Opsional, untuk `/credit` dan `/machine restart` |
| `SMOL_MACHINE_ID` | Opsional, ID machine untuk `/machine restart` |

## Catatan

- Kalau machine restart penuh, bot dan API sama-sama tidak bangun otomatis
  (image tidak punya systemd). Jalankan lagi supervisor API dan `run-bot.sh`.
- Log bot ada di `bot.log` di folder yang sama.
- Ganti token kapan pun lewat BotFather (`/revoke`), lalu perbarui `.env`.
- Jangan pernah commit file `.env` — sudah tercantum di `.gitignore`.

## Perintah tambahan

- `/deploy [force]` — update api-server dari `origin/main`: fetch, fast-forward,
  install, build, restart, cek healthz; rollback otomatis kalau gagal.
  Selesai/gagal, log deploy (secret disensor) dilampirkan sebagai dokumen.
- `/backup` — export MongoDB ke `/workspace/backups/*.json.gz` (simpan 7 terakhir,
  juga otomatis tiap Senin 07.05 WIB) dan file-nya **diunggah ke Telegram
  sebagai dokumen** dengan caption tanggal, jumlah collection/dokumen, dan
  ukuran. Kalau file melebihi batas dokumen Telegram 50 MB, bot memberi tahu
  dan file tetap tersimpan di machine. Backup mingguan otomatis juga mengunggah
  dokumennya.
- `/domain` — cek DNS, HTTPS, masa berlaku sertifikat dan domain (cek mingguan,
  alert kalau < 30 hari).
- `/credit` — sisa kredit smol (butuh `SMOL_API_KEY`); alert harian kalau rendah.
- `/machine restart confirm` — restart machine via API smol (butuh
  `SMOL_API_KEY` + `SMOL_MACHINE_ID`). Bot ikut mati dan supervisor harus
  dinyalakan manual setelah machine siap.
- Notifikasi otomatis: pesan form kontak baru (dipantau dari log API, isi
  lengkapnya tetap di email), laporan harian 07.00 WIB, watchdog API.
