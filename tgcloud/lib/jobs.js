// Долгие операции: задача + «сторож».
//
// Платформа обрывает слишком долгую задачу и не повторяет её. Чтобы
// пользователь не остался без ответа, вместе с задачей ставится «сторож»
// (tasks/watchdog.js): если к его пробуждению работа не закончена, он
// запускает её ещё раз на другом зеркале или сообщает о неудаче. Попытки
// могут идти одновременно, отвечает та, что первой вызовет claim().

import { kv, tasks } from 'sdk';
import { JOB_TTL, LAST_WATCHDOG_DELAY, MAX_ATTEMPTS, RETRY_DELAY, WATCHDOG_DELAY } from './config.js';

const key = (id) => `job:${id}`;

async function launch(job, delay = 0) {
  await tasks.enqueue(job.kind, job, { delay });
  await tasks.enqueue('watchdog', { id: job.id, run: job.run }, {
    delay: delay + (job.attempt < MAX_ATTEMPTS ? WATCHDOG_DELAY : LAST_WATCHDOG_DELAY),
  });
}

/** Ставит работу в очередь. false — такая уже выполняется (повторное нажатие). */
export async function startJob(kind, id, input) {
  const job = { id, kind, run: 1, attempt: 1, input };
  if (!(await kv.add(key(id), job, { ttl: JOB_TTL }))) return false;
  try {
    await launch(job);
  } catch (e) {
    await kv.delete(key(id));
    throw e;
  }
  return true;
}

/** Следующий запуск той же работы: повтор или второй этап. */
export async function relaunch(job, changes, delay) {
  const next = { ...job, ...changes, run: job.run + 1 };
  await kv.set(key(job.id), next, { ttl: JOB_TTL });
  await launch(next, delay);
}

/** Повтор чуть позже после быстрой ошибки. false — попытки кончились. */
export async function retryLater(job) {
  if (job.attempt >= MAX_ATTEMPTS) return false;
  await relaunch(job, { attempt: job.attempt + 1 }, RETRY_DELAY);
  return true;
}

export const getJob = (id) => kv.get(key(id), { consistent: true });

/**
 * Не запущена ли уже следующая попытка. Устаревший запуск может ответить
 * найденным, но не должен сообщать о неудаче: новая попытка ещё идёт.
 */
export const isCurrent = async (job) => (await getJob(job.id))?.run === job.run;

/** Право ответить пользователю. Достаётся ровно одному запуску. */
export const claim = (job) => kv.delete(key(job.id));
