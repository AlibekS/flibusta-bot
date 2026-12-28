// Поиск книг и список форматов.

import { cache } from 'sdk';
import { FORMATS_CACHE_TTL, MAX_RESULTS, SEARCH_CACHE_TTL } from './config.js';
import { looksLikeOpds, parseBookFormats, parseOpds, parseWebAuthors, parseWebSearch } from './parse.js';

const normalize = (query) => query.trim().toLowerCase().replace(/\s+/g, ' ');

// Ключи хранилища — только ASCII до 128 символов, поэтому запрос хешируется
// (cyrb53), а сам текст лежит в значении на случай совпадения хешей.
function searchKey(query) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < query.length; i++) {
    const c = query.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `search:${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

export async function cachedSearch(query) {
  const q = normalize(query);
  const hit = await cache.get(searchKey(q));
  return hit?.q === q ? hit.books : null;
}

export async function rememberSearch(query, books) {
  if (!books.length) return; // вдруг это был сбой
  const q = normalize(query);
  await cache.set(searchKey(q), { q, books }, { ttl: SEARCH_CACHE_TTL });
}

export const cachedFormats = (bookId) => cache.get(`formats2:${bookId}`);
const rememberFormats = (bookId, formats) =>
  cache.set(`formats2:${bookId}`, formats, { ttl: FORMATS_CACHE_TTL });

// Название нужно для имени файла, а в кнопке скачивания есть только номер книги
export const rememberTitles = (books) =>
  Promise.all(books.map((b) => cache.set(`title:${b.id}`, b.title)));
export const cachedTitle = (bookId) => cache.get(`title:${bookId}`);

/** Первые MAX_RESULTS книг без повторов в порядке приоритета групп. */
export function mergeBooks(groups) {
  const byId = new Map();
  for (const book of groups.flat()) {
    if (book && !byId.has(book.id)) byId.set(book.id, book);
  }
  return [...byId.values()].slice(0, MAX_RESULTS);
}

/** OPDS-лента → { entries, otherEngine }. */
async function opds(client, path) {
  const { status, text } = await client.get(path, looksLikeOpds);
  if (status !== 200) return { entries: [], otherEngine: false };
  // flibusta.site работает на другом движке, его выдаёт шаблон поиска в ленте.
  // Он приписывает fb2 и epub всем книгам подряд, даже если их нет. Без
  // форматов бот посмотрит настоящие на странице книги.
  const otherEngine = text.includes('?q={searchTerms}');
  const entries = parseOpds(text).map((e) => (otherEngine ? { ...e, formats: [] } : e));
  return { entries, otherEngine };
}

async function toBooks(entries) {
  const books = entries.filter((e) => e.id);
  // Форматы уже есть в выдаче — страницу книги потом открывать не придётся
  await Promise.all(books.slice(0, 20).filter((e) => e.formats.length).map((e) => rememberFormats(e.id, e.formats)));
  return books.map((e) => ({ id: e.id, title: e.title || 'Без названия', author: e.author || 'Неизвестен' }));
}

async function byTitle(client, term) {
  const q = encodeURIComponent(term);
  const { entries, otherEngine } = await opds(client, `/opds/search?searchType=books&searchTerm=${q}`);
  if (entries.length || !otherEngine) return toBooks(entries);
  // Другой движок не понимает searchTerm и ждёт запрос в q. Слать q всем
  // нельзя: flibusta.is отвечает на него 404.
  return toBooks((await opds(client, `/opds/search?q=${q}`)).entries);
}

async function byWebSearch(client, query) {
  const { status, text } = await client.get(`/booksearch?ask=${encodeURIComponent(query)}`);
  return status === 200 ? parseWebSearch(text) : [];
}

/** «Рэй Далио Принципы»: первые слова — автор, остальные ищем в названиях его книг. */
async function byAuthor(client, name, titleWords) {
  const words = titleWords.map((w) => w.toLowerCase());
  const groups = await Promise.all((await findAuthors(client, name)).map(async (author) => {
    // Страница автора, а не OPDS: она одинакова на всех зеркалах, и на ней
    // сразу все книги, а OPDS местами отдаёт только оглавление.
    const { status, text } = await client.get(`/a/${author.id}`);
    if (status !== 200) return [];
    return parseWebSearch(text)
      .filter((b) => words.some((w) => b.title.toLowerCase().includes(w)))
      .map((b) => ({ ...b, author: author.name }));
  }));
  return groups.flat();
}

async function findAuthors(client, name) {
  const q = encodeURIComponent(name);
  const { entries } = await opds(client, `/opds/search?searchType=authors&searchTerm=${q}`);
  const found = entries.find((e) => e.authorId);
  if (found) return [{ id: found.authorId, name: found.title || name }];
  // Движок flibusta.site искать авторов в OPDS не умеет, поэтому берём их со
  // страницы поиска. Там бывают однофамильцы и дубли.
  const { status, text } = await client.get(`/booksearch?ask=${q}`);
  return status === 200 ? parseWebAuthors(text).slice(0, 3) : [];
}

export const queryWords = (query) => query.trim().split(/\s+/).filter((w) => w.length > 1);

/**
 * Ждёт стратегии в порядке приоритета и останавливается, набрав достаточно.
 * onPartial получает уже найденное: если задачу оборвут, «сторож» покажет это.
 */
async function collect(strategies, onPartial) {
  const groups = strategies.map(() => []);
  const running = strategies.map(async (promise, i) => {
    groups[i] = await promise;
    if (groups[i].length) await onPartial?.(mergeBooks(groups));
  });
  running.forEach((p) => p.catch(() => {}));

  let failure = null;
  let failed = 0;
  for (let i = 0; i < running.length; i++) {
    try {
      await running[i];
    } catch (e) {
      failure = e;
      failed++;
      console.warn(`Стратегия поиска ${i} не сработала: ${e.message}`);
    }
    const books = mergeBooks(groups.slice(0, i + 1));
    if (books.length >= MAX_RESULTS) return books;
  }
  if (failed === running.length) throw failure;
  return mergeBooks(groups);
}

/** Основной поиск: по названию, на сайте и через автора — параллельно. */
export function searchBooks(client, query, onPartial) {
  const words = queryWords(query);
  const strategies = [byTitle(client, query), byWebSearch(client, query)];
  for (let i = words.length - 1; i > Math.max(0, words.length - 4); i--) {
    strategies.push(byAuthor(client, words.slice(0, i).join(' '), words.slice(i)));
  }
  return collect(strategies, onPartial);
}

/** Запасной поиск по отдельным словам: берём книги, где совпало хотя бы два. */
export function searchByWords(client, query, onPartial) {
  const words = queryWords(query);
  const lower = words.map((w) => w.toLowerCase());
  const longest = [...words].sort((a, b) => b.length - a.length).slice(0, 4);
  return collect(longest.map(async (word) => {
    const scored = (await byTitle(client, word)).map((book) => {
      const text = `${book.title} ${book.author}`.toLowerCase();
      return { book, score: lower.filter((w) => text.includes(w)).length };
    });
    return scored.filter((s) => s.score > 1).sort((a, b) => b.score - a.score).map((s) => s.book);
  }), onPartial);
}

/** Форматы со страницы книги: [] — заблокирована, null — узнать не удалось. */
export async function loadFormats(client, bookId) {
  const isBookPage = (text) => text.includes(`/b/${bookId}`);
  const { status, text } = await client.get(`/b/${bookId}`, isBookPage);
  if (status !== 200 || !isBookPage(text)) return null;
  const formats = parseBookFormats(text, bookId);
  await rememberFormats(bookId, formats);
  return formats;
}
