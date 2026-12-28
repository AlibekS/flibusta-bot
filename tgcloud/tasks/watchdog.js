// Просыпается через WATCHDOG_DELAY секунд после запуска работы. Если она всё
// ещё не закончена, зеркало висит (или задачу уже оборвали): пробуем другое,
// а когда попытки кончились, отвечаем тем, что есть.

import { cache } from 'sdk';
import { queryWords } from '../lib/books.js';
import { MAX_ATTEMPTS } from '../lib/config.js';
import { claim, getJob, relaunch } from '../lib/jobs.js';
import { removeStatus, send, sendFormats, sendResults, TEXT } from '../lib/ui.js';

export default async function ({ id, run }) {
  const job = await getJob(id);
  if (!job || job.run !== run) return; // закончена или уже перезапущена

  const { chatId, bookId, fmt, query, statusId } = job.input;
  const partial = job.kind === 'search' ? await cache.get(`partial:${id}`) : null;
  if (!partial && job.attempt < MAX_ATTEMPTS && job.kind !== 'formats') {
    console.warn(`Работа ${id} зависла, попытка ${job.attempt + 1}`);
    const attempt = job.attempt + 1;
    // Напоследок — поиск по словам: запросов меньше, шансов успеть больше
    const byWords = job.kind === 'search' && attempt === MAX_ATTEMPTS && queryWords(query).length > 1;
    await relaunch(job, { attempt, input: byWords ? { ...job.input, byWords } : job.input });
    return;
  }

  if (!(await claim(job))) return;
  if (job.kind === 'formats') await sendFormats(chatId, bookId, null);
  else if (job.kind === 'download') await send(chatId, TEXT.noMirror(fmt));
  else if (partial) await sendResults(chatId, query, partial);
  else await send(chatId, TEXT.unavailable);
  await removeStatus(chatId, statusId);
}
