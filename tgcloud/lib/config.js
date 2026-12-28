// Настройки бота. Переменных окружения на Telegram Serverless нет, поэтому
// всё, что раньше задавалось на Render, живёт здесь.

// Порядок = приоритет. Дополняется списком из MIRRORS_URL (см. tasks/checkMirrors.js).
export const DEFAULT_MIRRORS = [
  'https://flibusta.is',
  'https://flibusta.site',
  'https://flisland.net',
  'https://flibusta.net',
];

export const MIRRORS_URL =
  'https://raw.githubusercontent.com/AlibekS/flibusta-bot/main/mirrors.txt';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export const MAX_RESULTS = 5;
// Telegram принимает до 50 МБ, но fetch платформы получает не больше 30
export const FILE_LIMIT = 30 * 1024 * 1024;

// Официально предел не назван, но по замерам платформа обрывает задачу
// примерно через 30 секунд, и сама задача узнать об этом не может. «Сторож»
// просыпается раньше и запускает следующую попытку параллельно с застрявшей,
// а после последней ждёт, пока она точно закончится.
export const WATCHDOG_DELAY = 20; // секунды
export const LAST_WATCHDOG_DELAY = 40;
export const MAX_ATTEMPTS = 3;
// Зеркала часто отвечают 502/503, а через несколько секунд уже работают
export const RETRY_DELAY = 5;
export const JOB_TTL = 600;

export const SEARCH_CACHE_TTL = 3600;
export const FORMATS_CACHE_TTL = 6 * 3600;
