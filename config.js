module.exports = {
  // Telegram Bot
  botToken: process.env.BOT_TOKEN || 'ISI_TOKEN_BOT_KAMU',
  ownerId: process.env.OWNER_ID || '8809271296',
  // Channel notifikasi untuk antrian, persentase build, dan build sukses (bukan error build).
  ownerChannelId: process.env.NOTIFY_CHANNEL_ID || process.env.OWNER_CHANNEL_ID || '',
  ownerName: process.env.OWNER_NAME || '@tzuyashop',
  botUsername: process.env.BOT_USERNAME || 'flutterforge_bot',
  brandName: 'FlutterForge Bot',
  sessionName: 'FlutterForge Bot',
  groupMode: true,
  groupOnly: false,
  timezone: process.env.TZ || 'Asia/Jakarta',

  // Thumbnail / menu
  menuImage: 'https://cdn.phototourl.com/member/2026-11-04-bd3663a7-bf4c-4540-9afb-eb4a684621d1.jpg',
  menuTextFile: './media/welcome.txt',

  // Rich Message & Local Telegram Bot API endpoint
  // Isi TELEGRAM_API_ROOT dengan server Local Bot API untuk upload & kirim langsung via Telegram hingga 2 GB (2000 MB).
  richApiBase: process.env.RICH_API_BASE || process.env.TELEGRAM_API_ROOT || 'https://api.telegram.org',
  telegramApiRoot: process.env.TELEGRAM_API_ROOT || '',

  // =========================================================
  // GITHUB MULTI-WORKER CLOUD BUILDER (100% Gratis & Unlimited)
  // =========================================================
  github: {
    token: process.env.GITHUB_TOKEN || '',
    workerTokens: process.env.GITHUB_WORKERS || '',
    repoName: process.env.GITHUB_REPO || 'flutterforge-builds',
    privateRepo: true,
    flutterChannel: process.env.FLUTTER_CHANNEL || 'stable',
    flutterVersion: process.env.FLUTTER_VERSION || '',
    javaVersion: '21',
    workflowFile: '.github/workflows/flutterforge-build.yml'
  },

  build: {
    maxPerWorker: 10,
    maxQueueSize: 100,
    pollIntervalMs: 5000,
    timeoutMs: 30 * 60 * 1000,
    maxUploadMb: process.env.TELEGRAM_API_ROOT ? 2000 : 20,
    maxUrlUploadMb: 2000,
    maxTelegramFileMb: process.env.TELEGRAM_API_ROOT ? 1950 : 49.5,
    supportedChannels: ['stable', 'beta', 'master'],
    defaultPlugins: [
      'cupertino_icons: ^1.0.8',
      'http: ^1.2.2',
      'provider: ^6.1.2',
      'shared_preferences: ^2.3.2',
      'path_provider: ^2.1.4',
      'url_launcher: ^6.3.0',
      'intl: ^0.19.0',
      'flutter_svg: ^2.0.10+1',
      'google_fonts: ^6.2.1'
    ]
  },

  // Dua role saja: Owner dan User (semua 100% gratis & unlimited)
  roles: {
    user: {
      key: 'user',
      name: 'User',
      badge: '👤',
      unlimited: true,
      modes: ['debug', 'release', 'aab', 'split-apk', 'web']
    },
    owner: {
      key: 'owner',
      name: 'Owner',
      badge: '👑',
      unlimited: true,
      modes: ['debug', 'release', 'aab', 'split-apk', 'web']
    }
  },

  datacenter: '',
  richFooter: '⭐ FlutterForge Bot'
};
