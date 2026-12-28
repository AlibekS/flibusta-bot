import { api, kv } from 'sdk';
import { cachedFormats } from '../lib/books.js';
import { FORMATS } from '../lib/formats.js';
import { getJob, startJob } from '../lib/jobs.js';
import { quietly, removeStatus, send, sendFormats, TEXT } from '../lib/ui.js';

const answer = (call, text) => quietly(api.answerCallbackQuery({ callback_query_id: call.id, text }));

export default async function (call) {
  const chatId = call.message?.chat.id;
  const [, action, bookId, fmt] = call.data?.match(/^(book|dl)_(\d+)(?:_([a-z0-9]+))?$/) ?? [];
  if (!chatId || !action || (action === 'dl' && !FORMATS.includes(fmt))) {
    await answer(call);
    return;
  }
  try {
    if (action === 'book') await chooseBook(call, chatId, bookId);
    else await download(call, chatId, bookId, fmt);
  } catch (e) {
    console.error(e);
    await send(chatId, TEXT.error);
  }
}

async function chooseBook(call, chatId, bookId) {
  await answer(call);
  const formats = await cachedFormats(bookId);
  if (formats) {
    await sendFormats(chatId, bookId, formats);
    return;
  }
  await quietly(api.sendChatAction({ chat_id: chatId, action: 'typing' }));
  await startJob('formats', `f:${chatId}:${bookId}`, { chatId, bookId });
}

async function download(call, chatId, bookId, fmt) {
  // Книгу уже отправляли: файл хранится у Telegram, Флибуста не нужна
  const fileKey = `doc:${bookId}:${fmt}`;
  const fileId = await kv.get(fileKey);
  if (fileId) {
    try {
      await api.sendDocument({ chat_id: chatId, document: fileId });
      await answer(call);
      return;
    } catch (e) {
      if (e.code !== 400) throw e;
      await kv.delete(fileKey); // file_id протух — скачаем заново
    }
  }
  const jobId = `d:${chatId}:${bookId}:${fmt}`;
  if (await getJob(jobId)) {
    await answer(call, 'Уже скачиваю, подождите…');
    return;
  }
  await answer(call);
  const { message_id: statusId } = await send(chatId, TEXT.downloading(fmt));
  let started = false;
  try {
    started = await startJob('download', jobId, { chatId, bookId, fmt, statusId });
  } finally {
    if (!started) await removeStatus(chatId, statusId);
  }
}
