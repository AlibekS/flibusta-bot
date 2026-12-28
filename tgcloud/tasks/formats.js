import { loadFormats } from '../lib/books.js';
import { claim } from '../lib/jobs.js';
import { createClient } from '../lib/mirrors.js';
import { sendFormats } from '../lib/ui.js';

export default async function (job) {
  const { chatId, bookId } = job.input;
  let formats = null;
  try {
    formats = await loadFormats(await createClient({ attempt: job.attempt }), bookId);
  } catch (e) {
    // Не повод сдаваться: покажем обычные форматы, скачивание попробует само
    console.warn(`Страница книги ${bookId} недоступна: ${e.message}`);
  }
  if (await claim(job)) await sendFormats(chatId, bookId, formats);
}
