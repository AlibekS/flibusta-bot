// Тексты и отправка сообщений.

import { api } from 'sdk';
import { rememberTitles } from './books.js';
import { DEFAULT_FORMATS, formatLabel } from './formats.js';

const nameOf = (fmt) => (fmt === 'download' ? 'оригинал' : fmt.toUpperCase());

export const TEXT = {
  welcome: '👋 Привет! Напишите название книги или автора, и я найду её на Флибусте.',
  searching: '🔍 Ищу…',
  notFound: '📚 По вашему запросу ничего не найдено.',
  unavailable: '😔 Библиотека сейчас недоступна. Попробуйте, пожалуйста, чуть позже.',
  error: '⚠️ Что-то пошло не так. Попробуйте ещё раз.',
  chooseFormat: 'Выберите формат для скачивания:',
  tooBig: '⚠️ Файл слишком большой (больше 30 МБ). Попробуйте другой формат.',
  blocked:
    '🔒 Эта книга недоступна для скачивания на Флибусте — скорее всего, ' +
    'её удалили по требованию правообладателя.\n\n' +
    'Попробуйте другое издание из результатов поиска.',
  downloading: (fmt) => `⏳ Скачиваю ${nameOf(fmt)}…`,
  otherFormat: (fmt, actual) => `ℹ️ ${nameOf(fmt)} у этой книги нет, на Флибусте только ${nameOf(actual)}.`,
  noFormat: (fmt) => `⚠️ Формата ${nameOf(fmt)} нет у этой книги. Выберите другой:`,
  notServed: (fmt) =>
    `⚠️ Флибуста не отдала файл ${nameOf(fmt)}. ` +
    'Попробуйте ещё раз через минуту или выберите другой формат.',
  noMirror: (fmt) =>
    `😔 Ни одно зеркало Флибусты сейчас не отдаёт файл ${nameOf(fmt)}. ` +
    'Попробуйте чуть позже или другой формат.',
};

export const send = (chatId, text, extra = {}) => api.sendMessage({ chat_id: chatId, text, ...extra });

/** Не критично, если не получилось (сообщение удалили, статус устарел). */
export async function quietly(promise) {
  try {
    return await promise;
  } catch (e) {
    console.log(`Необязательный запрос не прошёл: ${e.message}`);
    return null;
  }
}

export const removeStatus = (chatId, messageId) =>
  messageId ? quietly(api.deleteMessage({ chat_id: chatId, message_id: messageId })) : null;

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s, max) => ([...s].length > max ? `${[...s].slice(0, max).join('')}…` : s);

export async function sendResults(chatId, query, books) {
  await quietly(rememberTitles(books));
  const lines = books.map((b, i) =>
    `<b>${i + 1}. ${escape(cut(b.title, 300))}</b> — <i>${escape(cut(b.author, 100))}</i>\n\n`);
  return send(chatId, `🔍 <b>Результаты поиска «${escape(cut(query, 200))}»:</b>\n\n${lines.join('')}`, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: books.map((b, i) => [
        { text: `📖 ${i + 1}. ${cut(b.title, 25)}`, callback_data: `book_${b.id}` },
      ]),
    },
  });
}

/** formats: [] — книга заблокирована, null — неизвестны, показываем обычные. */
export function sendFormats(chatId, bookId, formats, text = TEXT.chooseFormat) {
  if (formats?.length === 0) return send(chatId, TEXT.blocked);
  const buttons = (formats ?? DEFAULT_FORMATS).map((f) => ({
    text: formatLabel(f),
    callback_data: `dl_${bookId}_${f.split('.')[0]}`,
  }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  return send(chatId, text, { reply_markup: { inline_keyboard: rows } });
}
