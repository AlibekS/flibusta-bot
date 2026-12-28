// Фейк платформы: хранилища, Bot API, сеть и очередь задач.

const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

function store() {
  const data = new Map();
  const check = (key) => {
    if (!/^[A-Za-z0-9_\-.:/]{1,128}$/.test(key)) throw new Error(`Недопустимый ключ: ${key}`);
  };
  return {
    data,
    async get(key) { check(key); return clone(data.get(key)); },
    async set(key, value) { check(key); data.set(key, clone(value)); return true; },
    async add(key, value) { check(key); if (data.has(key)) return false; data.set(key, clone(value)); return true; },
    async delete(key) { check(key); return data.delete(key); },
  };
}

export const cache = store();
export const kv = store();
export const queue = [];
export const calls = [];
export const requests = [];
let routes = () => { throw new Error('нет сети'); };
let messageId = 1000;

export function reset(handler) {
  cache.data.clear();
  kv.data.clear();
  queue.length = calls.length = requests.length = 0;
  routes = handler;
}

export const tasks = {
  async enqueue(name, input, { delay = 0 } = {}) { queue.push({ name, input: clone(input), delay }); },
};

export class InputFile {
  constructor(bytes, name) { this.bytes = bytes; this.name = name; }
}

export const api = new Proxy({}, {
  get: (_, method) => async (params) => {
    calls.push({ method, ...params });
    if (method === 'sendDocument') return { document: { file_id: 'FILE_ID' } };
    return { message_id: ++messageId };
  },
});

export const HANG = Symbol('hang');

/** routes(url) → HANG | { status, body, headers, url } либо бросает ошибку сети. */
export async function fetch(url) {
  requests.push(url);
  const r = await routes(url);
  if (r === HANG) return new Promise(() => {});
  const bytes = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body ?? new Uint8Array();
  const headers = new Map(Object.entries(r.headers ?? {}));
  const status = r.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: r.url ?? url,
    headers: { get: (k) => headers.get(k) ?? null },
    text: async () => new TextDecoder().decode(bytes),
    body: (async function* () {
      for (let i = 0; i < bytes.length; i += 3) yield bytes.slice(i, i + 3);
    })(),
  };
}

/** Выполняет очередь. Задачу, которая не завершилась за 100 мс, «обрывает платформа». */
export async function drain() {
  while (queue.length) {
    queue.sort((a, b) => a.delay - b.delay);
    const { name, input } = queue.shift();
    const { default: run } = await import(`../../tgcloud/tasks/${name}.js`);
    await Promise.race([run(input, { task: { name } }), new Promise((r) => { setTimeout(r, 100); })]);
  }
}
