import { api, InputFile, kv } from 'sdk';
import { cachedTitle, loadFormats } from '../lib/books.js';
import { FILE_LIMIT } from '../lib/config.js';
import { claim, isCurrent, retryLater } from '../lib/jobs.js';
import { createClient, fetchFile, MirrorUnavailable } from '../lib/mirrors.js';
import { bookFilename, filenameFrom, formatOf } from '../lib/parse.js';
import { quietly, removeStatus, send, sendFormats, TEXT } from '../lib/ui.js';

export default async function (job) {
  const { chatId, fmt, statusId } = job.input;
  await quietly(api.sendChatAction({ chat_id: chatId, action: 'upload_document' }));

  let reply;
  try {
    reply = await prepare(job);
  } catch (e) {
    console.error(e);
    if (!(await isCurrent(job)) || (await retryLater(job))) return;
    const text = e instanceof MirrorUnavailable ? TEXT.noMirror(fmt) : TEXT.notServed(fmt);
    reply = () => send(chatId, text);
  }
  if (!(await claim(job))) return;
  await reply();
  await removeStatus(chatId, statusId);
}

/** Скачивает книгу и возвращает функцию, которая ответит пользователю. */
async function prepare({ input: { chatId, bookId, fmt }, attempt }) {
  const { res, isFile } = await fetchFile(`/b/${bookId}/${fmt}`, { attempt });
  if (!isFile) {
    console.warn(`Книга ${bookId} (${fmt}) не скачалась: HTTP ${res.status}, ${res.url}`);
    // Нет ссылок совсем — книга заблокирована, нет одной — нет формата
    const formats = await loadFormats(await createClient(), bookId).catch(() => null);
    if (formats?.length === 0) return () => send(chatId, TEXT.blocked);
    if (formats && !formats.some((f) => f.split('.').includes(fmt))) return () => sendFormats(chatId, bookId, formats, TEXT.noFormat(fmt));
    return () => send(chatId, TEXT.notServed(fmt));
  }

  if (Number(res.headers.get('content-length')) > FILE_LIMIT) return () => send(chatId, TEXT.tooBig);
  const bytes = await readBody(res);
  if (!bytes) return () => send(chatId, TEXT.tooBig);

  const original = filenameFrom(res.headers.get('content-disposition'),
    res.url.match(/\/([^/?]+\.[a-z0-9]{2,5})(?:\?|$)/i)?.[1] ?? `book_${bookId}.${fmt === 'download' ? 'bin' : fmt}`);
  // На просьбу о fb2 Флибуста может молча отдать оригинал в epub
  const actual = fmt === 'download' ? fmt : formatOf(original) ?? fmt;
  const caption = actual === fmt ? undefined : TEXT.otherFormat(fmt, actual);
  const name = bookFilename(await quietly(cachedTitle(bookId)), original);
  return async () => {
    try {
      const sent = await api.sendDocument({ chat_id: chatId, document: new InputFile(bytes, name), caption });
      if (sent.document) await kv.set(`doc:${bookId}:${actual}`, sent.document.file_id);
    } catch (e) {
      console.error(e);
      await send(chatId, TEXT.notServed(fmt));
    }
  };
}

/** Тело ответа целиком или null, если оно больше лимита. */
async function readBody(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    // Байты, превращённые в текст, уже не восстановить: файл дошёл бы битым
    if (typeof chunk === 'string') throw new Error('fetch отдал файл текстом, а не байтами');
    size += chunk.length;
    if (size > FILE_LIMIT) return null;
    chunks.push(chunk);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
