import { cachedSearch } from '../lib/books.js';
import { startJob } from '../lib/jobs.js';
import { removeStatus, send, sendResults, TEXT } from '../lib/ui.js';

export default async function (message) {
  const chatId = message.chat.id;
  const query = message.text?.trim();
  if (!query) return;
  if (/^\/(start|help)(@\w+)?(\s|$)/.test(query)) {
    await send(chatId, TEXT.welcome, { reply_parameters: { message_id: message.message_id } });
    return;
  }
  if (query.startsWith('/')) return;

  const cached = await cachedSearch(query);
  if (cached) {
    await sendResults(chatId, query, cached);
    return;
  }

  const status = await send(chatId, TEXT.searching);
  let started = false;
  try {
    started = await startJob('search', `s:${chatId}:${message.message_id}`, {
      chatId, query, statusId: status.message_id,
    });
  } catch (e) {
    console.error(e);
    await send(chatId, TEXT.error);
  }
  if (!started) await removeStatus(chatId, status.message_id);
}
