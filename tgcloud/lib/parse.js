// Разбор ответов Флибусты. В среде нет ни DOMParser, ни npm-пакетов, поэтому
// OPDS и HTML разбираются регулярными выражениями — разметка у Флибусты простая.

import { FORMATS } from './formats.js';

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] === '#') {
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return NAMED[e.toLowerCase()] ?? all;
  });
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3]);
  }
  return out;
}

const stripTags = (s) => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function element(xml, name) {
  const m = xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
  if (!m) return null;
  const cdata = m[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return cdata ? cdata[1].trim() : stripTags(m[1]);
}

/** Путь без домена: ссылки бывают абсолютными и со старым доменом. */
export const pathOf = (href) => href.replace(/^(?:https?:)?\/\/[^/]+/i, '').replace(/[?#].*$/, '');

const byFormatOrder = (a, b) => FORMATS.indexOf(a.split('.')[0]) - FORMATS.indexOf(b.split('.')[0]);

export const looksLikeOpds = (text) => {
  const head = text.slice(0, 5000);
  return head.includes('<feed') && head.toLowerCase().includes('opds');
};

/** OPDS-лента → [{ id, title, author, formats, authorId }]. */
export function parseOpds(xml) {
  return [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map(([, body]) => {
    const links = [...body.matchAll(/<link\b([^>]*)>/gi)].map((m) => attrs(m[1]));
    let id = null;
    let authorId = null;
    for (const { href = '' } of links) {
      id ??= href.match(/\/b\/(\d+)/)?.[1] ?? null;
      authorId ??= href.match(/\/opds\/(?:a|author)\/(\d+)/)?.[1] ?? null;
    }
    id ??= element(body, 'id')?.match(/\d+/)?.[0] ?? null;

    // Форматы из ссылок на скачивание. Пустой список ещё не значит, что
    // книга заблокирована, — просто ссылок в этой записи не было.
    const formats = [];
    for (const { href = '', rel = '' } of links) {
      if (!rel.includes('acquisition')) continue;
      const m = pathOf(href).match(/\/b\/(\d+)\/([a-z0-9]+)\/?$/);
      if (m && m[1] === id && FORMATS.includes(m[2]) && !formats.includes(m[2])) formats.push(m[2]);
    }
    const author = element(body, 'author') === null ? null
      : element(body.match(/<author\b[\s\S]*?<\/author>/i)[0], 'name');
    return { id, title: element(body, 'title'), author, formats: formats.sort(byFormatOrder), authorId };
  });
}

/** Содержимое <div id="main"> с учётом вложенных div; нет такого — весь документ. */
function mainBlock(html) {
  const open = html.match(/<div\b[^>]*\bid\s*=\s*["']main["'][^>]*>/i);
  if (!open) return html;
  const start = open.index + open[0].length;
  const re = /<(\/?)div\b[^>]*>/gi;
  re.lastIndex = start;
  let depth = 1;
  for (let m; (m = re.exec(html));) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index);
  }
  return html.slice(start);
}

/** Страница /booksearch → [{ id, title, author }]. */
export function parseWebSearch(html) {
  const found = [];
  const openItems = [];
  for (const m of mainBlock(html).matchAll(/<li\b[^>]*>|<\/li>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (m[1] === undefined) {
      if (m[0][1] === '/') openItems.pop();
      else openItems.push({ author: null });
      continue;
    }
    const href = attrs(m[1]).href ?? '';
    const text = stripTags(m[2]);
    if (/\/a\/\d+/.test(href)) {
      for (const li of openItems) li.author ??= text;
    }
    const id = href.match(/\/b\/(\d+)/)?.[1];
    if (id && text && !/^(скачать|читать)/i.test(text)) {
      found.push({ id, title: text, li: openItems.at(-1) });
    }
  }
  // Автор в строке стоит после названия, поэтому подставляем его в конце.
  return found.map(({ id, title, li }) => ({ id, title, author: li?.author || 'Неизвестен' }));
}

/** Раздел «Найденные писатели» страницы /booksearch → [{ id, name }]. */
export function parseWebAuthors(html) {
  const section = mainBlock(html).match(/<h3>[^<]*писател[\s\S]*?(?=<h3|$)/i)?.[0] ?? '';
  return [...section.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ id: (attrs(m[1]).href ?? '').match(/\/a\/(\d+)/)?.[1], name: stripTags(m[2]) }))
    .filter((a) => a.id);
}

/** Форматы со страницы книги; [] — ссылок нет, книга заблокирована. */
export function parseBookFormats(html, bookId) {
  const found = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const link = pathOf(attrs(m[1]).href ?? '').match(/^\/b\/(\d+)\/([a-z0-9]+)\/?$/);
    if (!link || link[1] !== String(bookId) || !FORMATS.includes(link[2])) continue;
    // «(скачать epub)» — есть только оригинал, и это его формат
    const ext = link[2] === 'download' && stripTags(m[2]).match(/скачать\s+([a-z0-9]+)/i)?.[1].toLowerCase();
    const format = FORMATS.includes(ext) ? `download.${ext}` : link[2];
    if (!found.includes(format)) found.push(format);
  }
  return found.sort(byFormatOrder);
}

/**
 * Название книги с расширением исходного файла: «857081.fb2.zip» →
 * «Мастер и Маргарита.fb2.zip». Без названия имя остаётся прежним.
 */
export function bookFilename(title, original) {
  const name = [...(title ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ')]
    .slice(0, 100).join('').replace(/^[\s.]+|[\s.]+$/g, '');
  const ext = original.match(/(?:\.(?:fb2|epub|mobi|pdf|djvu|txt|rtf|docx?|html?))?\.[a-z0-9]{2,5}$/i)?.[0] ?? '';
  return name ? name + ext : original;
}

/** Настоящий формат по имени файла: «857081.fb2.zip» → fb2; неизвестный — null. */
export function formatOf(filename) {
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)(?:\.zip)?$/)?.[1];
  return ext !== 'download' && FORMATS.includes(ext) ? ext : null;
}

/** Имя файла из Content-Disposition; Флибуста шлёт UTF-8 байтами latin-1. */
export function filenameFrom(disposition, fallback) {
  const raw = (disposition || '').match(/filename="?([^";]+)"?/)?.[1];
  if (!raw) return fallback;
  if ([...raw].some((c) => c.charCodeAt(0) > 0xff)) return raw;
  try {
    return decodeURIComponent([...raw].map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
  } catch {
    return raw;
  }
}
