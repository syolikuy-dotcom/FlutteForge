C PANEL VVIP TZUYA - V3.0.0

YANG BARU
1. SEMUA pesan bot memakai Rich Message (sendRichMessage / editMessageText rich_message):
   menu, profil, ping, bantuan, hasil panel, notifikasi owner, pengingat sholat, balasan error.
   Jika endpoint Rich tidak tersedia, bot otomatis fallback ke pesan HTML biasa.
   Diagnosa: owner bisa kirim /richtest untuk melihat bagian HTML mana yang diterima/ditolak Rich API.
   Jika sebuah kartu ditolak, bot otomatis mencoba versi lebih sederhana (tanpa gambar, lalu tanpa blockquote)
   sebelum jatuh ke pesan foto biasa.
2. Tombol TOOLS di menu utama (juga /tools):
   /downtt     TikTok tanpa watermark
   /downig     Video Instagram
   /downspoty  Lagu Spotify lewat link
   /hd         HD kan foto (kirim hasil sebagai foto + file asli)
   /hdvideo    HD kan video
   /downtthd   TikTok HD 1080p + 60 FPS
   Alur: command/tombol -> bot minta REPLY pesan -> kirim link/foto/video -> animasi angka 1,2,3,4,5,1,...
   -> pesan berubah jadi centang -> hasil dikirim. (Telegram tidak bisa mengubah pesan teks menjadi video,
   jadi centang dihapus setelah hasil terkirim.)
   Shortcut: /downtt <link> langsung diproses tanpa reply.
3. Tombol MSG di Owner Menu (juga /msg), khusus owner:
   /broadcast  teruskan pesan ke semua pengguna bot (user yang tercatat di database/limit.json)
   /sharemsg   teruskan pesan ke semua grup yang tercatat (database/prayer.json)
   Pesan dikirim dengan copyMessage (tanpa label "Forwarded from"), semua jenis pesan didukung.
   Setelah selesai bot menampilkan tabel total / berhasil / gagal.
   Catatan: broadcast ke user hanya sukses jika user pernah /start bot di private chat.

WEB DOWNLOADER OTOMATIS (BARU)
Bot membuka situs lewat browser tanpa tampilan (Playwright + Chromium), menempel link, menekan tombol,
menutup popup iklan, lalu mengambil file. Tidak perlu API. Situs diatur di config.js -> tools.web.sites:
   instagram : https://fastdl.app/id3Uw     (/downig)
   spotify   : https://spotdown.org/en2     (/downspoty)
   tiktok    : https://ssstik.io/id         (cadangan /downtt & /downtthd jika tikwm gagal)
Urutan: API (jika diisi) -> web downloader.
INSTALASI (wajib agar fitur web jalan):
   npm install                      (memasang playwright-core)
   npx playwright install chromium  (unduh Chromium ~150MB)
   Jika Chromium sudah ada di server: isi tools.web.executablePath (mis. /usr/bin/chromium).
   Chromium butuh RAM sekitar 300-500MB saat dipakai dan library sistem (libnss3, libatk, dll).
   Pada panel hosting yang terbatas, instalasi ini sering gagal; bot tetap berjalan dan fitur
   web menjawab "Browser gagal dijalankan".
CATATAN JUJUR: engine web bersifat GENERIK (cari kolom input, tekan tombol download, ambil link baru).
   Sudah diuji lulus pada situs TIRUAN di Chromium asli (hasil tertunda, popup iklan, tombol "Get Link",
   fallback TikTok). BELUM diuji ke fastdl.app / spotdown.org / ssstik.io asli. Jika situs memasang
   captcha / Cloudflare atau mengubah tampilannya, bot membalas pesan galat yang jelas dan perlu disesuaikan.

PENGATURAN PROVIDER (config.js -> tools)
- TikTok (/downtt, /downtthd): default tikwm.com, langsung jalan.
- Instagram: web downloader (di atas), atau isi tools.cobaltApi (instance cobalt sendiri) ATAU tools.instagramApi (https://provider/api?url={url}).
- Spotify: web downloader (di atas), atau isi tools.spotifyApi (https://provider/api?url={url}).
- /hd & /hdvideo: tanpa API = peningkatan LOKAL ffmpeg (upscale 2x Lanczos, denoise, sharpen; video ke 1080p-class 60 FPS).
  Ini bukan AI. Untuk hasil mirip Wink / AI Enhance isi tools.hdPhoto.api / tools.hdVideo.api (upload multipart,
  respon boleh file langsung atau JSON berisi url).
- /downtthd: ambil versi HD TikTok, lalu perhalus ke 1080p 60 FPS dengan ffmpeg (interpolasi 'blend').
  Frame rate 60 hasil interpolasi, bukan rekaman asli 60 FPS. Ubah tools.downtthd.interpolation ke 'mci' untuk lebih halus (berat).

BATASAN
- Server wajib punya ffmpeg + ffprobe (apt install ffmpeg) untuk /hd, /hdvideo, /downtthd.
- Bot API hanya bisa mengunduh file maksimal 20MB (untuk /hd dan /hdvideo) dan mengirim maksimal 50MB.
- Teks instruksi memakai kata "REPLY" (di permintaan tertulis "REPLAY").
- Respons provider pihak ketiga dan kepatuhan terhadap ToS / hak cipta konten (terutama Spotify) adalah tanggung jawab pemilik bot.

KEAMANAN (TIDAK DIUBAH DARI v2.5)
- Fitur "add" masih terbuka: SIAPA PUN di grup yang mengetik `add` menjadi reseller permanen.

PENGGUNAAN
npm install && npm start  (isi botToken, ownerId, domain, plta di config.js)

PENGUJIAN
- node --check lolos untuk semua file.
- Diuji dengan server provider tiruan + ffmpeg asli + Chromium asli (situs tiruan): downtt, downig, hd, hdvideo, downtthd (1080x1920, 60 FPS).
- Alur reply, animasi 1-5, pengiriman hasil, dan broadcast diuji dengan Telegraf tiruan.
- BELUM diuji ke Telegram asli, endpoint Rich Message asli, tikwm asli, maupun provider Instagram/Spotify/HD AI.
