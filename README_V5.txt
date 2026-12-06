C PANEL VVIP TZU - V5.0.0

YANG BARU
1. Tampilan kartu bergaya rich.js: gambar banner, judul <h1>, subjudul <h2>, tabel
   otomatis dari baris "Label : Nilai", pemisah, dan footer (config.richFooter).
2. 5 SERVER PTERODACTYL di config.js -> servers[]. Tiap server punya:
   name, domain, plta (ptla_), pltc (ptlc_), enabled, loc, nest, egg.
   Isi semua 5 slot. Slot dengan data kosong / placeholder otomatis ❌ OFF.
3. Menu CREATE PANEL -> pilih SERVER 1-5 -> pilih paket -> kirim username.
   Di atas daftar server ada status:  ✅ ON = siap dipakai,  ❌ OFF = tidak bisa dipakai.
4. Status ON = enabled + data valid + panel bisa diakses (cek otomatis, cache 60 detik).
5. Owner: /listcadp (atau tombol Owner Menu > Server ON/OFF) untuk menyalakan/mematikan
   tiap server. Pengaturan disimpan di database/servers.json.

INSTALASI
npm install && npm start
Jika web downloader perlu Chromium: npm run setup-browser (pastikan disk cukup).
