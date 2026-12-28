import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calls, drain, HANG, kv, requests, reset } from './fake-sdk.js';
import onMessage from '../../tgcloud/handlers/message.js';
import onCallback from '../../tgcloud/handlers/callback_query.js';
import checkMirrors from '../../tgcloud/tasks/checkMirrors.js';
import { bookFilename, filenameFrom, formatOf, parseBookFormats, parseOpds, parseWebAuthors, parseWebSearch } from '../../tgcloud/lib/parse.js';
import { parseMirrorList } from '../../tgcloud/lib/mirrors.js';

for (const level of ['log', 'warn', 'error']) console[level] = () => {};

const feed = (body) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="x">${body}</feed>`;
const entry = (id, title, author, extra = '') =>
  `<entry><title>${title}</title><author><name>${author}</name></author><link href="/b/${id}" rel="alternate"/>${extra}</entry>`;
const page = (body) => ({ body: `<html><body>${body}</body></html>`, headers: { 'content-type': 'text/html' } });
const EMPTY = { body: feed('') };

const text = (t, id = 1) => ({ chat: { id: -5 }, message_id: id, text: t });
const click = (data) => ({ id: 'q', data, message: { chat: { id: -5 } } });
const sent = (method) => calls.filter((c) => c.method === method);
const lastText = () => sent('sendMessage').at(-1).text;
const byHost = (hosts) => (url) => {
  const { host } = new URL(url);
  if (!(host in hosts)) throw new Error('ENOTFOUND');
  const r = hosts[host];
  return typeof r === 'function' ? r(new URL(url)) : r;
};

test('OPDS: автор, сущности, форматы, id', () => {
  const [a, b] = parseOpds(feed(
    entry(400, 'Tom &amp; Джерри &#171;1&#187;', 'Клир',
      '<link href="/b/400/mobi" rel="http://opds-spec.org/acquisition/open-access"/>' +
      '<link rel="http://opds-spec.org/acquisition" href="https://old.site/b/400/epub"/>') +
    '<entry><title>Автор</title><id>tag:author:77</id><link href="https://old.site/opds/a/77?x=1"/></entry>'));
  assert.equal(a.title, 'Tom & Джерри «1»');
  assert.deepEqual([a.id, a.author, a.formats], ['400', 'Клир', ['epub', 'mobi']]);
  assert.deepEqual([b.id, b.authorId, b.author], ['77', '77', null]);
});

test('Веб-поиск: только основной блок, автор из своей строки', () => {
  const books = parseWebSearch(`<a href="/b/9">Реклама</a><div id="main"><div><ul>
    <li><a href="/b/1"><b>Прин</b>ципы</a> - <a href="/a/5">Рэй Далио</a></li>
    <li><a href="/b/2">Без автора</a> <a href="/b/2/read">читать</a></li></ul></div></div>
    <div id="side"><a href="/b/8">Новинка</a></div>`);
  assert.deepEqual(books, [
    { id: '1', title: 'Принципы', author: 'Рэй Далио' },
    { id: '2', title: 'Без автора', author: 'Неизвестен' },
  ]);
});

test('Форматы, имя файла и список зеркал', () => {
  assert.deepEqual(parseBookFormats('<a href="/b/1/read"></a><a href="/b/1/fb2"></a><a href="//x.y/b/1/epub"></a><a href="/b/2/pdf"></a>', 1), ['epub', 'fb2']);
  const latin1 = Buffer.from('Книга.epub').toString('latin1');
  assert.equal(filenameFrom(`attachment; filename="${latin1}"`, 'x'), 'Книга.epub');
  assert.equal(filenameFrom('attachment; filename="Книга.epub"', 'x'), 'Книга.epub');
  assert.equal(filenameFrom(null, 'x'), 'x');
  assert.deepEqual(parseMirrorList('# c\nhttps://A.is/\nb.site\nhttp://z.onion\n'), ['https://a.is', 'https://b.site']);
});

test('Поиск: результаты по приоритету, экранирование, кэш', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname, searchParams }) => {
      if (pathname === '/booksearch') return page('<div id="main"><li><a href="/b/2">Два</a></li></div>');
      return searchParams.get('searchType') === 'books' ? { body: feed(entry(1, 'A &lt;b&gt;', 'X')) } : EMPTY;
    },
  }));
  await onMessage(text('Рэй  Далио'));
  await drain();
  assert.match(lastText(), /1\. A &lt;b&gt;.*\n\n.*2\. Два/s);
  assert.deepEqual(sent('sendMessage').at(-1).reply_markup.inline_keyboard.map((r) => r[0].callback_data), ['book_1', 'book_2']);
  assert.equal(sent('deleteMessage').length, 1);

  const before = requests.length;
  await onMessage(text('рэй далио', 2));
  assert.equal(requests.length, before, 'повторный запрос — из кэша');
  assert.match(lastText(), /Два/);
});

test('Поиск через автора, а затем по отдельным словам', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname, searchParams }) => {
      if (pathname === '/a/7') return page('<div id="main"><a href="/b/3">Принципы жизни</a> <a href="/b/3/read">(читать)</a> <a href="/b/4">Другое</a></div>');
      if (searchParams.get('searchTerm') === 'Рэй Далио') return { body: feed('<entry><title>Далио Рэй</title><link href="/opds/author/7"/></entry>') };
      if (searchParams.get('searchTerm') === 'мастер') return { body: feed(entry(5, 'Мастер и Маргарита', 'Б') + entry(6, 'Мастер', 'В')) };
      return pathname === '/booksearch' ? page('') : EMPTY;
    },
  }));
  await onMessage(text('Рэй Далио Принципы'));
  await drain();
  assert.match(lastText(), /Принципы жизни<\/b> — <i>Далио Рэй/);
  assert.doesNotMatch(lastText(), /Другое/);

  await onMessage(text('мастер маргарита', 2));
  await drain();
  assert.match(lastText(), /Мастер и Маргарита/);
  assert.doesNotMatch(lastText(), /<b>2\./);
});

test('Движок flibusta.site: запрос в q, авторы только на странице поиска', async () => {
  const site = '<div id="main"><h3>Найденные серии:</h3><a href="/s/1">С</a><h3>Найденные писатели:</h3><ul>' +
    '<li><a href="/a/8">Д. Мережковский</a></li><li><a href="/a/9">Дмитрий <b>Мережковский</b></a></li></ul>' +
    '<h3>Найденные книги:</h3><li><a href="/b/1">Мережковский</a> - <a href="/a/5">Белый</a></li></div>';
  assert.deepEqual(parseWebAuthors(site), [{ id: '8', name: 'Д. Мережковский' }, { id: '9', name: 'Дмитрий Мережковский' }]);
  reset(byHost({
    'flibusta.is': ({ pathname, searchParams }) => {
      if (pathname === '/a/9') return page('<div id="main"><a href="/b/110977">Пушкин</a></div>');
      if (pathname === '/booksearch') return page(searchParams.get('ask') === 'Мережковский' ? site : '');
      const hint = '<link rel="search" href="/opds/search?q={searchTerms}"/>';
      return { body: feed(searchParams.get('q') === 'Белый' ? entry(7, 'Найдено', 'А') : hint) };
    },
  }));
  await onMessage(text('Мережковский Пушкин'));
  await drain();
  assert.match(lastText(), /Пушкин<\/b> — <i>Дмитрий Мережковский/);
  await onMessage(text('Белый', 2));
  await drain();
  assert.match(lastText(), /Найдено/);
});

test('Половина запросов висит: после переключения они повторяются сразу', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname }) => (pathname === '/booksearch' ? { status: 503 } : HANG),
    'flibusta.site': { body: feed(entry(1, 'Книга', 'А')) },
  }));
  await onMessage(text('книга'));
  const { queue } = await import('./fake-sdk.js');
  const [{ input }] = queue.splice(0); // без сторожа: он не должен понадобиться
  await (await import('../../tgcloud/tasks/search.js')).default(input);
  assert.match(lastText(), /Книга/);
});

test('Устаревшая попытка не сообщает о неудаче, пока идёт новая', async () => {
  reset(byHost({}));
  await onMessage(text('книга'));
  const { queue } = await import('./fake-sdk.js');
  const [{ input }] = queue.splice(0);
  await kv.set(`job:${input.id}`, { ...input, run: 2, attempt: 2 });
  await (await import('../../tgcloud/tasks/search.js')).default(input);
  assert.equal(sent('sendMessage').length, 1, 'только статус');
});

test('Мёртвое зеркало: переключаемся и запоминаем', async () => {
  const author = { body: feed('<entry><title>Клир</title><link href="/opds/a/7"/></entry>') };
  reset(byHost({
    'flibusta.is': { status: 504 },
    'flibusta.site': ({ searchParams }) => (searchParams.get('searchType') === 'authors' ? author : { body: feed(entry(1, 'Книга', 'А')) }),
  }));
  await onMessage(text('Клир книга'));
  await drain();
  assert.match(lastText(), /Книга/);
  assert.equal(await kv.get('mirror'), 'https://flibusta.site');
  const toNew = requests.filter((u) => u.startsWith('https://flibusta.site') && !u.includes('searchType=authors'));
  assert.equal(new Set(toNew).size, toNew.length, 'новое зеркало не нагружаем дважды');
});

test('Зависшее зеркало: сторож повторяет на другом', async () => {
  reset(byHost({ 'flibusta.is': HANG, 'flibusta.site': { body: feed(entry(1, 'Книга', 'А')) } }));
  await onMessage(text('книга'));
  await drain();
  assert.match(lastText(), /Книга/);
  assert.equal(sent('sendMessage').length, 2, 'статус и один ответ');
});

test('Последняя попытка — лёгкий поиск по словам', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname, searchParams }) => {
      if (searchParams.get('searchType') === 'authors') return EMPTY;
      if (pathname === '/booksearch' || searchParams.get('searchTerm').includes(' ')) return HANG;
      return { body: feed(entry(5, 'Мастер и Маргарита', 'Б')) };
    },
  }));
  await onMessage(text('мастер маргарита'));
  await drain();
  assert.match(lastText(), /Мастер и Маргарита/);
  assert.equal(sent('sendMessage').length, 2);
});

test('Часть поиска зависла: показываем найденное', async () => {
  reset(byHost({ 'flibusta.is': ({ pathname }) => (pathname === '/booksearch' ? HANG : { body: feed(entry(1, 'Книга', 'А')) }) }));
  await onMessage(text('книга'));
  await drain();
  assert.match(lastText(), /Книга/);
  assert.equal(sent('sendMessage').length, 2);
});

for (const [name, routes] of [['лежат', {}], ['висят', { 'flibusta.is': HANG, 'flibusta.site': HANG, 'flisland.net': HANG, 'flibusta.net': HANG }]]) {
  test(`Все зеркала ${name}: пользователь получает ровно один ответ`, async () => {
    reset(byHost(routes));
    await onMessage(text('книга'));
    await drain();
    assert.match(lastText(), /недоступна/);
    assert.equal(sent('sendMessage').length, 2);

    await onCallback(click('dl_1_epub'));
    await drain();
    assert.match(lastText(), /Ни одно зеркало/);
    assert.equal(sent('sendMessage').length, 4, 'ещё статус и один ответ');
    assert.equal(sent('deleteMessage').length, 2, 'оба статуса убраны');
  });
}

test('Выбор книги: форматы, блокировка, недоступная страница', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname }) => {
      if (pathname === '/b/100') return page('<a href="/b/100/fb2">fb2</a>');
      if (pathname === '/b/200') return page('<a href="/b/200">Книга</a>');
      return { status: 500 };
    },
  }));
  const buttons = () => sent('sendMessage').at(-1).reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  await onCallback(click('book_100'));
  await drain();
  assert.deepEqual(buttons(), ['dl_100_fb2']);
  await onCallback(click('book_200'));
  await drain();
  assert.match(lastText(), /правообладателя/);
  await onCallback(click('book_300'));
  await drain();
  assert.deepEqual(buttons(), ['dl_300_epub', 'dl_300_fb2', 'dl_300_mobi']);
});

test('Скачивание: файл с запасного зеркала, повторный клик, потом file_id', async () => {
  const book = { body: 'BOOKDATA', headers: { 'content-type': 'application/epub+zip', 'content-disposition': 'attachment; filename="a.epub"' } };
  reset(byHost({ 'flibusta.is': HANG, 'flibusta.site': book }));
  await onCallback(click('dl_1_epub'));
  await onCallback(click('dl_1_epub'));
  assert.match(sent('answerCallbackQuery').at(-1).text, /Уже скачиваю/);
  await drain();
  const [doc] = sent('sendDocument');
  assert.equal(new TextDecoder().decode(doc.document.bytes), 'BOOKDATA');
  assert.equal(doc.document.name, 'a.epub');
  assert.equal(sent('sendDocument').length, 1);
  assert.equal(await kv.get('mirror:file'), 'https://flibusta.site');

  const before = requests.length;
  await onCallback(click('dl_1_epub'));
  assert.equal(sent('sendDocument').at(-1).document, 'FILE_ID');
  assert.equal(requests.length, before);
});

test('Форматы: оригинал с настоящим расширением', () => {
  const html = '<a href="/b/5/read">(читать)</a> <a href="/b/5/download">(скачать epub)</a>';
  assert.deepEqual(parseBookFormats(html, 5), ['download.epub']);
  assert.deepEqual(['1.fb2.zip', 'Klir.5.epub', '1.zip', 'x', 'a.download'].map(formatOf), ['fb2', 'epub', null, null, null]);
});

test('Есть только EPUB: одна кнопка, а на просьбу о FB2 — честная подпись', async () => {
  const hint = '<link rel="search" href="/opds/search?q={searchTerms}"/>';
  const lies = ['fb2', 'epub'].map((f) => `<link rel="http://opds-spec.org/acquisition" href="/b/5/${f}"/>`).join('');
  const original = { body: 'EPUB', url: 'https://static.x/b.usr/Klir.5.epub', headers: { 'content-type': 'application/octet-stream' } };
  reset(byHost({
    'flibusta.is': ({ pathname }) => {
      if (pathname === '/b/5') return page('<a href="/b/5/download">(скачать epub)</a>');
      if (pathname.startsWith('/b/5/')) return original;
      return pathname === '/booksearch' ? page('') : { body: feed(hint + entry(5, 'Привычки', 'Клир', lies)) };
    },
  }));
  await onMessage(text('привычки'));
  await drain();
  await onCallback(click('book_5'));
  await drain();
  assert.deepEqual(sent('sendMessage').at(-1).reply_markup.inline_keyboard, [[{ text: '📘 EPUB', callback_data: 'dl_5_download' }]]);
  await onCallback(click('dl_5_download'));
  await drain();
  await onCallback(click('dl_5_fb2')); // старая кнопка
  await drain();
  const [first, second] = sent('sendDocument');
  assert.deepEqual([first.document.name, first.caption], ['Привычки.epub', undefined]);
  assert.match(second.caption, /FB2 у этой книги нет.*только EPUB/);
  assert.equal(await kv.get('doc:5:fb2'), null, 'epub не запоминаем как fb2');
});

test('Временная ошибка зеркал: ждём и пробуем снова', async () => {
  let failures = 2; // первая попытка спрашивает flibusta.is дважды
  reset((url) => {
    if (!url.includes('flibusta.is')) throw new Error('ENOTFOUND');
    return failures-- > 0 ? { status: 503 } : { body: 'BOOK', headers: { 'content-type': 'application/zip' } };
  });
  await onCallback(click('dl_1_epub'));
  await drain();
  assert.equal(sent('sendDocument').length, 1);
  assert.deepEqual(sent('sendMessage').map((m) => m.text), ['⏳ Скачиваю EPUB…']);
});

test('Файл называется как книга', async () => {
  assert.equal(bookFilename('Мастер и Маргарита', '857081.fb2.zip'), 'Мастер и Маргарита.fb2.zip');
  assert.equal(bookFilename('Кто: "я"/ты?..', 'Avtor_Kniga.12.epub'), 'Кто я ты.epub');
  assert.equal(bookFilename('???', '1.pdf'), '1.pdf');
  assert.equal(bookFilename(null, '1.pdf'), '1.pdf');
  assert.equal([...bookFilename('я'.repeat(300), '1.epub')].length, 105);

  reset(byHost({
    'flibusta.is': ({ pathname }) => (pathname === '/b/1/fb2'
      ? { body: 'x', headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="1.fb2.zip"' } }
      : { body: feed(entry(1, 'Война &amp; мир', 'Толстой')) }),
  }));
  await onMessage(text('война'));
  await drain();
  await onCallback(click('dl_1_fb2'));
  await drain();
  assert.equal(sent('sendDocument')[0].document.name, 'Война & мир.fb2.zip');
});

test('Скачивание: нет формата и слишком большой файл', async () => {
  reset(byHost({
    'flibusta.is': ({ pathname }) => (pathname === '/b/1/pdf'
      ? { body: 'x', headers: { 'content-type': 'application/pdf', 'content-length': String(31 * 1024 * 1024) } }
      : page('<a href="/b/1/fb2">fb2</a>')),
  }));
  await onCallback(click('dl_1_epub'));
  await drain();
  assert.match(lastText(), /Формата EPUB нет/);
  await onCallback(click('dl_1_pdf'));
  await drain();
  assert.match(lastText(), /слишком большой/);
});

test('Проверка по расписанию уходит с мёртвого и с зависшего зеркала', async () => {
  const alive = { 'flibusta.net': { body: feed('') }, 'raw.githubusercontent.com': { body: 'https://flibusta.is\nhttps://flibusta.net\n' } };
  reset(byHost({ ...alive, 'flibusta.is': { status: 503 } }));
  await checkMirrors();
  assert.equal(await kv.get('mirror'), 'https://flibusta.net');

  reset(byHost({ ...alive, 'flibusta.is': HANG }));
  await Promise.race([checkMirrors(), new Promise((r) => { setTimeout(r, 50); })]);
  assert.equal(await kv.get('mirror'), null);
  await checkMirrors();
  assert.equal(await kv.get('mirror'), 'https://flibusta.net');
});
