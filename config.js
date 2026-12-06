module.exports = {
  // Telegram Bot
  botToken: 'ISI_TOKEN_BOT_KAMU',
  ownerId: 'ISI_ID_OWNER',
  // ID channel/grup owner untuk notifikasi setiap panel user berhasil dibuat.
  // Contoh channel privat: -1001234567890. Bot wajib menjadi admin dan boleh mengirim pesan.
  ownerChannelId: '',
  ownerName: '@tzuyashop',
  botUsername: 'tzuya_bot',
  sessionName: 'Tzuya V3',
  defaultLimit: 50,
  groupMode: true,
  timezone: 'Asia/Jakarta',

  // Thumbnail / menu
  menuImage: 'https://cdn.phototourl.com/member/2026-11-04-bd3663a7-bf4c-4540-9afb-eb4a684621d1.jpg',
  menuTextFile: './media/welcome.txt',

  // Rich Message API endpoint (harus mendukung sendRichMessage untuk tabel HTML asli).
  // Jika provider API kamu berbeda, ubah base URL ini.
  richApiBase: 'https://api.telegram.org',

  // =========================================================
  // PTERODACTYL: 5 SERVER
  // Isi domain, PLTA (Application API Key, diawali ptla_) dan PLTC (Client API Key, diawali ptlc_)
  // untuk tiap server. Server yang data-nya kosong / masih placeholder otomatis tampil ❌ OFF.
  // enabled: false = server dimatikan. Owner juga bisa ON/OFF lewat /listcadp.
  // loc / nest / egg = ID location, nest, dan egg untuk server tersebut.
  // WAJIB: domain tanpa /api di belakang, contoh https://panel.domain.com
  // =========================================================
  servers: [
    { name: 'SERVER 1', domain: 'https://DOMAIN-PTERODACTYL-KAMU-1.com', plta: 'ptla_APPLICATION_API_KEY_KAMU_1', pltc: 'ptlc_CLIENT_API_KEY_KAMU_1', enabled: true, loc: '1', nest: '5', egg: '15' },
    { name: 'SERVER 2', domain: 'https://DOMAIN-PTERODACTYL-KAMU-2.com', plta: 'ptla_APPLICATION_API_KEY_KAMU_2', pltc: 'ptlc_CLIENT_API_KEY_KAMU_2', enabled: true, loc: '1', nest: '5', egg: '15' },
    { name: 'SERVER 3', domain: 'https://DOMAIN-PTERODACTYL-KAMU-3.com', plta: 'ptla_APPLICATION_API_KEY_KAMU_3', pltc: 'ptlc_CLIENT_API_KEY_KAMU_3', enabled: true, loc: '1', nest: '5', egg: '15' },
    { name: 'SERVER 4', domain: 'https://DOMAIN-PTERODACTYL-KAMU-4.com', plta: 'ptla_APPLICATION_API_KEY_KAMU_4', pltc: 'ptlc_CLIENT_API_KEY_KAMU_4', enabled: true, loc: '1', nest: '5', egg: '15' },
    { name: 'SERVER 5', domain: 'https://DOMAIN-PTERODACTYL-KAMU-5.com', plta: 'ptla_APPLICATION_API_KEY_KAMU_5', pltc: 'ptlc_CLIENT_API_KEY_KAMU_5', enabled: true, loc: '1', nest: '5', egg: '15' }
  ],
  datacenter: '',
  // Footer di bawah setiap kartu Rich Message
  richFooter: '⭐ Bot API 10.3 — Rich Messages Enabled — 5 Server Mode',

  // =========================================================
  // TOOLS v3  (/downtt /downig /downspoty /hd /hdvideo /downtthd)
  // =========================================================
  tools: {
    animationMs: 2000,            // kecepatan animasi angka 1-5 (ms)
    pendingTtlMs: 600000,         // masa berlaku pesan instruksi reply (10 menit)
    maxFfmpeg: 2,                 // proses ffmpeg bersamaan

    // TikTok (/downtt & /downtthd) - default memakai tikwm
    tiktokApi: 'https://www.tikwm.com/api/',

    // Instagram (/downig) - isi SALAH SATU:
    cobaltApi: '',                // contoh: https://cobalt.domainkamu.com/  (instance cobalt sendiri)
    cobaltApiKey: '',
    instagramApi: '',             // atau endpoint JSON: https://provider/api?url={url}

    // Spotify (/downspoty) - endpoint JSON: https://provider/api?url={url}
    spotifyApi: '',

    // WEB DOWNLOADER OTOMATIS: bot membuka situs lewat browser tanpa tampilan (Playwright + Chromium).
    // Dipakai jika API di atas kosong / gagal. Paket playwright akan mencoba memasang Chromium saat npm install.
    web: {
      enabled: true,
      executablePath: '',        // isi jika Chromium sudah ada di server, mis. /usr/bin/chromium
      timeoutSec: 90,
      maxConcurrent: 1,          // 1 = hemat RAM
      idleCloseSec: 120,         // browser ditutup otomatis saat nganggur
      sites: {
        instagram: 'https://fastdl.app/id3Uw',
        spotify: 'https://spotdown.org/en2',
        tiktok: 'https://ssstik.io/id'   // cadangan jika tikwm gagal
      }
    },

    // Header tambahan untuk provider (mis. API key)
    providerHeaders: {},

    // /hd (foto). Kosongkan api = pakai peningkatan lokal ffmpeg (upscale 2x + denoise + sharpen)
    hdPhoto: { api: '', field: 'image', headers: {}, fields: {}, maxSide: 4096 },

    // /hdvideo. Kosongkan api = pakai peningkatan lokal ffmpeg
    hdVideo: { api: '', field: 'video', headers: {}, fields: {}, targetLong: 1920, fps: 60, interpolation: 'blend', crf: 18, timeoutSec: 600 },

    // /downtthd: ambil TikTok HD lalu perhalus ke 1080p 60 FPS
    // interpolation: 'blend' (cepat) atau 'mci' (lebih halus tapi sangat berat)
    downtthd: { enhance: true, targetLong: 1920, fps: 60, interpolation: 'blend', crf: 18, timeoutSec: 600 }
  }
};
