// По расписанию (tgcloud.jsonc): обновляет список зеркал и заранее уходит с
// мёртвого, пока на него не наткнулся пользователь.

import { fetch, kv } from 'sdk';
import { MIRRORS_URL } from '../lib/config.js';
import { currentMirror, parseMirrorList, probe, switchMirror } from '../lib/mirrors.js';

export default async function () {
  try {
    const res = await fetch(MIRRORS_URL);
    const list = res.ok ? parseMirrorList(await res.text()) : [];
    if (list.length) await kv.set('mirrors', list);
  } catch (e) {
    console.warn(`Список зеркал не загрузился: ${e.message}`);
  }

  const base = await currentMirror();
  // Отметка остаётся, если прошлую проверку оборвали, — значит, зеркало висит
  const hung = (await kv.get('mirror:checking')) === base;
  await kv.set('mirror:checking', base, { ttl: 3600 });
  try {
    if (hung) throw new Error('прошлая проверка зависла');
    const final = await probe(base);
    if (final !== base) await kv.set('mirror', final);
  } catch (e) {
    console.warn(`Зеркало ${base} не отвечает: ${e.message}`);
    await switchMirror(base).catch((err) => console.error(err));
  }
  await kv.delete('mirror:checking');
}
