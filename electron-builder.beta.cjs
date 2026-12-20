'use strict';

const { build } = require('./package.json');
const feed = process.env.FRAKTUM_BETA_FEED_URL;
const publisher = process.env.FRAKTUM_BETA_PUBLISHER?.trim();
if (Boolean(feed) !== Boolean(publisher)) throw new Error('Public Beta requires both the HTTPS feed and Windows publisher');
if (publisher && !/(?:^|,\s*)CN=/.test(publisher)) throw new Error('Public Beta requires the full Authenticode certificate subject');
const url = new URL(feed || 'https://updates.invalid/fraktum/public-beta/');
if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    !url.pathname.endsWith('/public-beta/')) throw new Error('Expected a dedicated HTTPS /public-beta/ feed');

module.exports = {
  ...build,
  appId: 'com.fraktum.launcher.publicbeta',
  forceCodeSigning: Boolean(publisher),
  productName: 'Fraktum Launcher Public Beta',
  directories: { output: 'dist-beta' },
  extraMetadata: { fraktumPublicBeta: true, ...(feed ? { fraktumBetaPublisher: publisher, fraktumBetaFeed: url.href } : {}) },
  files: [...build.files, '!dist-beta{,/**}', '!electron-builder.beta.cjs', '!**/*.md'],
  win: { ...build.win, verifyUpdateCodeSignature: true,
    ...(publisher ? { publisherName: publisher } : { signAndEditExecutable: false }) },
  nsis: { ...build.nsis, shortcutName: 'Fraktum Launcher Public Beta' },
  releaseInfo: { releaseName: 'Fraktum Launcher 1.5.1 · Единый аккаунт TatNet', releaseNotes: [
    'Fraktum TCG использует аккаунт TatNet лаунчера и отдельное хранилище каждого пользователя.',
    'Fraktum TCG устанавливается из проверенных готовых сборок, с историей выпусков и откатом.',
    'Карточка обновления лаунчера показывает дату, размер, изменения и ход скачивания.',
    'Командные репозитории FHub: синхронизация привязок и диагностика GitHub App.',
    'Импорт задач FHub из текста и JSON с предпросмотром и проверкой дубликатов.',
    'Обновлённый интерфейс FHub, просмотр репозиториев и Google Sheets.',
    'AI Manager в FHub: сводка проектов, загрузка команды и управление доступом MCP.',
    'Обновления Public Beta через отдельный HTTPS-канал. Установка только после подтверждения.',
  ].join('\n') },
  publish: [{ provider: 'generic', url: url.href, channel: 'public-beta' }],
};
