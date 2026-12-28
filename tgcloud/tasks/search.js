import { cache } from 'sdk';
import { queryWords, rememberSearch, searchBooks, searchByWords } from '../lib/books.js';
import { claim, isCurrent, relaunch, retryLater } from '../lib/jobs.js';
import { createClient, MirrorUnavailable } from '../lib/mirrors.js';
import { removeStatus, send, sendResults, TEXT } from '../lib/ui.js';

export default async function (job) {
  const { chatId, query, statusId, byWords } = job.input;
  let books = [];
  let failure = null;
  try {
    const client = await createClient({ attempt: job.attempt });
    const savePartial = (found) => cache.set(`partial:${job.id}`, found, { ttl: 600 });
    books = await (byWords ? searchByWords : searchBooks)(client, query, savePartial);
  } catch (e) {
    console.error(e);
    failure = e instanceof MirrorUnavailable ? TEXT.unavailable : TEXT.error;
  }

  if (!books.length && !(await isCurrent(job))) return;
  if (failure && (await retryLater(job))) return;

  // Второй этап — отдельной задачей, чтобы у него был свой запас времени
  if (!failure && !books.length && !byWords && queryWords(query).length > 1) {
    await relaunch(job, { attempt: 1, input: { ...job.input, byWords: true } });
    return;
  }

  if (!(await claim(job))) return;
  await rememberSearch(query, books);
  if (books.length) await sendResults(chatId, query, books);
  else await send(chatId, failure ?? TEXT.notFound);
  await removeStatus(chatId, statusId);
}
