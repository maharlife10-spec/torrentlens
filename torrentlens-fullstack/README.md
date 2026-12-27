# TorrentLens Full-Stack (WebSeed HTTPS + aria2c + WebTorrent)

Versi ini menggunakan **3 lapis pengunduh otomatis**:
1. **WebSeed HTTPS (`url-list`)** — jika file `.torrent` menyertakan URL server langsung, unduhan mengalir lewat HTTPS berkecepatan penuh tanpa menunggu peer P2P.
2. **`aria2c` (C++ multi-koneksi)** — jika `aria2c` terpasang, otomatis dipakai untuk unduhan torrent jauh lebih cepat (DHT penuh, UDP tracker, PEX, 16 koneksi).
3. **WebTorrent (fallback)** — otomatis aktif jika `aria2c` belum terpasang.

## Cara Menjalankan
1. Ekstrak folder `torrentlens-fullstack`.
2. *(Opsional tapi disarankan agar lebih cepat)* Pasang `aria2c`:
   - Windows (PowerShell): `winget install aria2.aria2`
   - Linux (Ubuntu/Debian): `sudo apt install aria2`
   - macOS: `brew install aria2`
3. Jalankan server di terminal dalam folder ini:
   ```bash
   npm install
   npm start
   ```
4. Buka browser ke **`http://127.0.0.1:3000`** (atau Live Server port `5500`, otomatis tersambung ke `http://127.0.0.1:3000`).
