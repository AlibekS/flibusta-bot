// Запросы к Флибусте с автоматическим переключением зеркал.
//
// Таймеров в среде нет, то есть оборвать зависший запрос по таймауту нельзя.
// Быстрые сбои (ошибка сети, 5xx, заглушка) обрабатываются здесь же, а
// зависания — «сторожем» (lib/jobs.js): он запускает задачу заново с
// attempt > 1, и тогда текущее зеркало считается подвёдшим.

import { fetch, kv } from 'sdk';
import { DEFAULT_MIRRORS, USER_AGENT } from './config.js';
import { looksLikeOpds } from './parse.js';

export class MirrorUnavailable extends Error {}

const PROBE_TERMS = ['пушкин', 'толстой', 'чехов', 'гоголь', 'лермонтов', 'тургенев'];

// 403/451 — типичный ответ блокировки, 5xx — сбой самого зеркала
const isBad = (status) => status === 403 || status === 429 || status === 451 || status >= 500;

const request = (base, path) => fetch(base + path, { headers: { 'User-Agent': USER_AGENT } });

const originOf = (url) => url?.match(/^https?:\/\/[^/?#]+/i)?.[0].toLowerCase() ?? null;

/** Список зеркал из текста (по одному в строке). Onion отбрасываем: Tor здесь нет. */
export function parseMirrorList(text) {
  const list = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => originOf(l.includes('://') ? l : `https://${l}`))
    .filter((m) => m && !m.endsWith('.onion'));
  return [...new Set(list)];
}

export async function allMirrors() {
  return [...new Set([...((await kv.get('mirrors')) ?? []), ...DEFAULT_MIRRORS])];
}

export const currentMirror = async () => (await kv.get('mirror')) ?? DEFAULT_MIRRORS[0];

/** Настоящий поиск, а не главная: бывает, что главная жива, а поиск висит. */
export async function probe(base) {
  const term = PROBE_TERMS[Math.floor(Math.random() * PROBE_TERMS.length)];
  const res = await request(base, `/opds/search?searchType=authors&searchTerm=${encodeURIComponent(term)}`);
  if (res.status !== 200 || !looksLikeOpds(await res.text())) throw new Error(`${base}: HTTP ${res.status}`);
  return originOf(res.url) ?? base; // мог перенаправить на новый домен
}

/** Выполняет fn для всех зеркал кроме failed: сначала https, затем http, в конце само failed. */
async function race(failed, fn) {
  const https = (await allMirrors()).filter((m) => m !== failed);
  const http = https.filter((m) => m.startsWith('https://')).map((m) => m.replace('https://', 'http://'));
  for (const tier of [https, http, [failed]]) {
    try {
      return await Promise.any(tier.map(fn));
    } catch {
      // в этой группе никто не ответил
    }
  }
  throw new MirrorUnavailable('Ни одно зеркало не отвечает');
}

/** Самое быстрое рабочее зеркало; запоминает его как текущее. */
export async function switchMirror(failed) {
  const next = await race(failed, probe);
  if (next !== failed) console.warn(`Переключаюсь с ${failed} на ${next}`);
  await kv.set('mirror', next);
  return next;
}

/**
 * Клиент на один запуск задачи: переключение зеркала происходит один раз на
 * всех, даже если параллельных запросов несколько.
 */
export async function createClient({ attempt = 1 } = {}) {
  let base = await currentMirror();
  if (attempt > 1) base = await switchMirror(base);
  const initial = base;
  let switching = null;
  let announceSwitch;
  // Запросы, зависшие на подвёдшем зеркале, ждать незачем: как только
  // нашлась замена, они повторяются на ней.
  const switched = new Promise((resolve) => { announceSwitch = resolve; });

  return {
    /** → { status, text }. validate(text) → false, если вместо данных пришла заглушка. */
    async get(path, validate) {
      const tryOnce = async (from) => {
        const res = await request(from, path);
        const text = isBad(res.status) ? '' : await res.text();
        return { status: res.status, text, bad: isBad(res.status) || (res.status === 200 && !!validate && !validate(text)) };
      };
      const from = base;
      let first = null;
      try {
        first = await (from === initial ? Promise.race([tryOnce(from), switched]) : tryOnce(from));
        if (first && !first.bad) return first;
      } catch (e) {
        console.log(`Ошибка запроса к ${from}: ${e.message}`);
      }
      if (base === from) {
        switching ??= switchMirror(from);
        base = await switching;
        if (base !== from) announceSwitch(null);
      }
      // Зеркало в целом живо, странный ответ — особенность этого запроса
      if (first && base === from) return first;
      try {
        return await tryOnce(base);
      } catch (e) {
        throw new MirrorUnavailable(e.message);
      }
    },
  };
}

const isFile = (res) => res.status === 200 && !(res.headers.get('content-type') ?? '').includes('text/html');

/**
 * Скачивание файла → { res, isFile }. Тело не читается: проигравшие гонку
 * зеркала не должны занимать память. Зеркало для файлов запоминается
 * отдельно: бывает, что поиск на зеркале работает, а скачивание — нет.
 */
export async function fetchFile(path, { attempt = 1 } = {}) {
  const first = (await kv.get('mirror:file')) ?? (await currentMirror());
  if (attempt === 1) {
    try {
      const res = await request(first, path);
      // Ответ без сбоя, но не файл (книга заблокирована) — другие ответят так же
      if (!isBad(res.status)) return { res, isFile: isFile(res) };
      console.warn(`Файл ${path} с ${first}: HTTP ${res.status}`);
    } catch (e) {
      console.warn(`Файл ${path} с ${first}: ${e.message}`);
    }
  }
  let notFile = null;
  try {
    const { base, res } = await race(first, async (base) => {
      const res = await request(base, path);
      if (isFile(res)) return { base, res };
      if (!isBad(res.status)) notFile ??= res;
      throw new Error(`${base}: HTTP ${res.status}`);
    });
    await kv.set('mirror:file', base);
    return { res, isFile: true };
  } catch (e) {
    if (notFile) return { res: notFile, isFile: false };
    throw e;
  }
}
