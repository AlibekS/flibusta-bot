"""
Автоматический выбор рабочего зеркала Флибусты.

Как это работает:
  * Есть список кандидатов (переменная окружения FLIBUSTA_MIRRORS, удалённый
    список MIRRORS_URL, последнее рабочее зеркало из файла состояния и
    встроенный список по умолчанию).
  * Все запросы идут через MirrorManager.get(). Если текущее зеркало не
    отвечает (таймаут, ошибка соединения, 5xx, заглушка провайдера вместо
    OPDS), менеджер параллельно проверяет всех кандидатов, переключается на
    рабочее и прозрачно повторяет запрос. Пользователь ничего не замечает.
  * Фоновый поток периодически проверяет текущее зеркало, поэтому чаще всего
    переключение происходит ещё до того, как кто-то из пользователей
    наткнётся на мёртвую ссылку.
  * Если сайт отвечает редиректом на новый домен, бот запоминает новый домен.
  * Tor: если задан TOR_PROXY (например socks5h://127.0.0.1:9050), в список
    кандидатов добавляются .onion-зеркала с самым низким приоритетом. Они
    используются только когда все обычные зеркала недоступны, а фоновая
    проверка возвращает бота на обычное зеркало, как только оно оживёт.
"""

import json
import logging
import os
import random
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

log = logging.getLogger("mirrors")

DEFAULT_MIRRORS = [
    "https://flibusta.is",
    "https://flibusta.site",
    "https://flisland.net",
    "https://flibusta.net",
]

# Официальный onion-адрес Флибусты (v3). Доступен только через Tor.
DEFAULT_ONION_MIRRORS = [
    "http://flibustaongezhld6dibs2dps6vm4nvqg2kp7vgowbu76tzopgnhazqd.onion",
]

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

# Коды, при которых считаем, что проблема в зеркале, а не в запросе
# (403/451 — типичный ответ блокировки, 52x — Cloudflare "origin down").
BAD_STATUSES = {403, 451, 429} | set(range(500, 600))

# Проверка зеркала делает настоящий поиск, а не просто открывает /opds:
# бывает, что главная отвечает мгновенно, а поиск (база данных) висит.
# Слово меняется, чтобы не попадать в кэш CDN.
PROBE_TERMS = ["пушкин", "толстой", "чехов", "гоголь", "лермонтов", "тургенев"]


class MirrorUnavailable(Exception):
    """Ни одно зеркало не отвечает."""


def normalize(url):
    """'flibusta.is' / 'https://flibusta.is/' -> 'https://flibusta.is'"""
    url = url.strip().rstrip("/")
    if not url or url.startswith("#"):
        return None
    if "://" not in url:
        # onion-сайты Флибусты работают по http (шифрование и так даёт Tor)
        url = ("http://" if url.endswith(".onion") else "https://") + url
    parts = urllib.parse.urlsplit(url)
    if not parts.netloc:
        return None
    return f"{parts.scheme}://{parts.netloc}"


def is_onion(base):
    return urllib.parse.urlsplit(base).hostname.endswith(".onion")


def looks_like_opds(text):
    return "<feed" in text[:5000] and "opds" in text[:5000].lower()


class MirrorManager:
    def __init__(
        self,
        mirrors=None,
        onion_mirrors=None,
        remote_list_url=None,
        state_file="mirror_state.json",
        tor_proxy=None,
        probe_timeout=30,
        request_timeout=30,
        tor_timeout=45,
        check_interval=600,
        failover_cooldown=60,
        max_concurrency=6,
        file_timeout=30,
        session=None,
    ):
        self.session = session or requests.Session()
        self.session.headers["User-Agent"] = USER_AGENT
        self.remote_list_url = remote_list_url
        self.state_file = state_file
        self.tor_proxy = tor_proxy
        self.probe_timeout = probe_timeout
        self.request_timeout = request_timeout
        self.tor_timeout = tor_timeout
        self.check_interval = check_interval
        self.failover_cooldown = failover_cooldown
        self.file_timeout = file_timeout

        all_static = [m for m in map(normalize, mirrors or DEFAULT_MIRRORS) if m]
        onions = [m for m in map(normalize, onion_mirrors or DEFAULT_ONION_MIRRORS) if m]
        self._static = [m for m in all_static if not is_onion(m)]
        self._onion = [m for m in all_static + onions if is_onion(m)]
        self._remote = []
        self._remote_fetched_at = 0
        self._lock = threading.Lock()
        self._last_failed_failover = 0
        self._pool = ThreadPoolExecutor(max_workers=12, thread_name_prefix="probe")
        # Не заваливаем один сайт десятком одновременных запросов от одного IP
        self._sem = threading.BoundedSemaphore(max_concurrency)
        # Скачивание файлов идёт в отдельном пуле, чтобы долгие загрузки не
        # занимали потоки проверки зеркал.
        self._file_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="file")
        # Зеркало, с которого в последний раз удалось скачать файл. Бывает,
        # что поиск на зеркале работает, а скачивание — нет (так было с
        # flibusta.is: поиск за 4 с, файл — 504 через минуту), поэтому для
        # файлов помним своё зеркало отдельно от основного.
        self._file_base = None

        saved = self._load_state()
        if saved and is_onion(saved) and not self.tor_proxy:
            saved = None
        self._current = saved or (self._static or self._onion)[0]

    # ---------- состояние ----------

    @property
    def base(self):
        return self._current

    @property
    def on_tor(self):
        return is_onion(self._current)

    def _load_state(self):
        try:
            with open(self.state_file, encoding="utf-8") as f:
                return normalize(json.load(f).get("current", ""))
        except (OSError, ValueError, AttributeError):
            return None

    def _save_state(self):
        try:
            with open(self.state_file, "w", encoding="utf-8") as f:
                json.dump({"current": self._current, "updated": int(time.time())}, f)
        except OSError as e:
            log.warning("Не удалось сохранить состояние зеркала: %s", e)

    # ---------- Tor ----------

    def _request_kwargs(self, base, timeout):
        """Для .onion — прокси Tor и увеличенный таймаут."""
        if is_onion(base):
            return {
                "proxies": {"http": self.tor_proxy, "https": self.tor_proxy},
                "timeout": max(timeout, self.tor_timeout),
            }
        return {"timeout": timeout}

    # ---------- список кандидатов ----------

    def _refresh_remote_list(self, force=False):
        if not self.remote_list_url:
            return
        if not force and time.time() - self._remote_fetched_at < 3600:
            return
        try:
            r = self.session.get(self.remote_list_url, timeout=self.probe_timeout)
            r.raise_for_status()
            mirrors = [m for m in map(normalize, r.text.splitlines()) if m]
            if mirrors and mirrors != self._remote:
                self._remote = mirrors
                log.info("Загружен удалённый список зеркал: %s", mirrors)
        except requests.RequestException as e:
            log.warning("Не удалось загрузить список зеркал %s: %s", self.remote_list_url, e)
        self._remote_fetched_at = time.time()

    def candidates(self, include_current=True):
        """Кандидаты по приоритету: текущий (если это не onion), удалённый
        список, статический, http-варианты (на случай протухшего
        сертификата) и в самом конце — onion-зеркала (если настроен Tor)."""
        ordered = ([self._current] if include_current else []) + self._remote + self._static
        clearnet = []
        for m in ordered:
            if m and not is_onion(m) and m not in clearnet:
                clearnet.append(m)
        for m in list(clearnet):
            if m.startswith("https://"):
                http = "http://" + m[len("https://"):]
                if http not in clearnet:
                    clearnet.append(http)

        onions = []
        if self.tor_proxy:
            for m in self._remote + self._onion:
                if is_onion(m) and m not in onions:
                    onions.append(m)
        return clearnet + onions

    # ---------- проверка ----------

    def probe(self, base):
        """Возвращает фактический адрес зеркала (с учётом редиректа) или None."""
        term = urllib.parse.quote(random.choice(PROBE_TERMS))
        t = time.time()
        try:
            r = self.session.get(
                f"{base}/opds/search?searchType=authors&searchTerm={term}",
                allow_redirects=True,
                **self._request_kwargs(base, self.probe_timeout),
            )
        except requests.RequestException as e:
            log.info("Проверка %s: недоступно (%s)", base, type(e).__name__)
            return None
        if r.status_code != 200 or not looks_like_opds(r.text):
            log.info("Проверка %s: некорректный ответ (HTTP %s)", base, r.status_code)
            return None
        final = normalize(r.url) or base
        log.info("Проверка %s: OK за %.1f с%s", base, time.time() - t,
                 f" (перенаправляет на {final})" if final != base else "")
        return final

    def _race(self, cands):
        """Проверяет кандидатов параллельно, возвращает самого быстрого рабочего."""
        if not cands:
            return None
        futures = [self._pool.submit(self.probe, c) for c in cands]
        for fut in as_completed(futures):
            final = fut.result()
            if final:
                return final
        return None

    def _select(self, cands, demote=None):
        """Выбор зеркала по уровням: сначала https, потом http-варианты, потом
        onion. Внутри уровня побеждает самое быстрое. Зеркало `demote`
        (только что подвело) рассматривается в последнюю очередь, иначе бот
        возвращается на «полуживой» сайт, у которого открывается главная,
        но не работает поиск."""
        tiers = [
            [c for c in cands if c.startswith("https://") and c != demote],
            [c for c in cands if c.startswith("http://") and not is_onion(c) and c != demote],
            [demote] if demote and not is_onion(demote) else [],
            [c for c in cands if is_onion(c)],
        ]
        for tier in tiers:
            final = self._race(tier)
            if final:
                return final
        return None

    def _switch(self, new):
        if new != self._current:
            log.warning("Переключаюсь на зеркало %s%s", new, " (через Tor)" if is_onion(new) else "")
        self._current = new
        self._last_failed_failover = 0
        self._save_state()

    def failover(self, failed_base=None):
        """Ищет рабочее зеркало. Потокобезопасно: если другой поток уже
        переключился, просто возвращает новое значение."""
        with self._lock:
            if failed_base and self._current != failed_base:
                return self._current  # кто-то уже переключил
            if time.time() - self._last_failed_failover < self.failover_cooldown:
                raise MirrorUnavailable("Все зеркала недоступны (кулдаун)")

            failed = failed_base or self._current
            self._refresh_remote_list(force=True)
            cands = self.candidates()
            log.warning("Зеркало %s не отвечает, ищу замену среди: %s", failed, cands)

            final = self._select(cands, demote=failed)
            if final:
                self._switch(final)
                return final

            self._last_failed_failover = time.time()
            log.error("Ни одно зеркало не отвечает")
            raise MirrorUnavailable("Все зеркала недоступны")

    def ensure_healthy(self):
        """Проверяет текущее зеркало и переключается при необходимости."""
        base = self._current
        final = self.probe(base)
        if final:
            if final != base:
                with self._lock:
                    if self._current == base:
                        self._switch(final)
            return self._current
        return self.failover(failed_base=base)

    def try_leave_tor(self):
        """Если сидим на onion (медленно), пробуем вернуться на обычное зеркало."""
        if not self.on_tor:
            return False
        clearnet = [c for c in self.candidates(include_current=False) if not is_onion(c)]
        final = self._select(clearnet)
        if final:
            with self._lock:
                self._switch(final)
            return True
        return False

    # ---------- запросы ----------

    def url(self, path_or_url):
        return urllib.parse.urljoin(self._current + "/", path_or_url)

    def get(self, path, validate=None, timeout=None, **kwargs):
        """GET относительно текущего зеркала с автоматическим переключением.

        validate(response) -> bool: доп. проверка содержимого. Если вернула
        False, проверяем здоровье зеркала и при необходимости переключаемся.
        404 и прочие «нормальные» ответы возвращаются как есть.
        """
        timeout = timeout or self.request_timeout
        if time.time() - self._last_failed_failover < self.failover_cooldown:
            # Только что убедились, что всё лежит — не заставляем пользователя ждать таймаут
            raise MirrorUnavailable("Все зеркала недоступны (кулдаун)")
        attempts = 3
        for attempt in range(attempts):
            base = self._current
            try:
                with self._sem:
                    r = self.session.get(
                        urllib.parse.urljoin(base + "/", path),
                        **self._request_kwargs(base, timeout),
                        **kwargs,
                    )
                bad = r.status_code in BAD_STATUSES or (
                    validate is not None and r.status_code == 200 and not validate(r)
                )
                if not bad:
                    return r
                log.info("Подозрительный ответ %s от %s%s", r.status_code, base, path)
                if attempt == 0:
                    # Это может быть и особенность конкретного запроса,
                    # поэтому сначала проверяем, живо ли зеркало в целом.
                    if self.ensure_healthy() == base:
                        return r
                else:
                    return r
            except requests.RequestException as e:
                log.info("Ошибка запроса к %s: %s", base, e)
                if attempt == attempts - 1:
                    raise MirrorUnavailable(str(e)) from e
                self.failover(failed_base=base)
        return r

    # ---------- скачивание файлов ----------

    def _fetch_from(self, base, path, cancel=None):
        """Один запрос файла к одному зеркалу. Возвращает ответ с
        прочитанным телом или None, если зеркало подвело (ошибка сети,
        таймаут, 5xx/403/429/451). Таймаут — на ожидание каждого блока
        данных, а не на всю загрузку, поэтому большой файл докачается."""
        timeout = self.tor_timeout if is_onion(base) else self.file_timeout
        kwargs = self._request_kwargs(base, timeout)
        kwargs["timeout"] = (min(10, kwargs["timeout"]), kwargs["timeout"])
        t = time.time()
        try:
            with self._sem:
                r = self.session.get(urllib.parse.urljoin(base + "/", path), stream=True, **kwargs)
                if r.status_code in BAD_STATUSES:
                    log.info("Файл %s с %s: HTTP %s за %.1f с", path, base, r.status_code, time.time() - t)
                    r.close()
                    return None
                if cancel is not None and cancel.is_set():
                    r.close()  # другое зеркало уже отдало файл
                    return None
                r.content  # читаем тело целиком
        except requests.RequestException as e:
            log.info("Файл %s с %s: %s за %.1f с", path, base, type(e).__name__, time.time() - t)
            return None
        log.info("Файл %s с %s: HTTP %s за %.1f с", path, base, r.status_code, time.time() - t)
        return r

    def fetch_file(self, path, validate=None):
        """Скачивание файла с запасными зеркалами.

        Сначала пробуем зеркало, с которого последний раз удалось скачать
        (или текущее). Если оно подвело — пробуем все остальные параллельно
        и берём первый настоящий файл; зеркало, которое его отдало,
        запоминаем для следующих скачиваний. Основное зеркало (для поиска)
        не трогаем и его здоровье не перепроверяем.

        validate(response) -> bool: «это файл, а не HTML-страница». Если
        первое зеркало ответило без сбоя, но не файлом (книга заблокирована,
        формата нет), ответ возвращается сразу — другие зеркала ответят так
        же. Если ни одно зеркало не ответило — MirrorUnavailable.
        """
        def ok(r):
            return r.status_code == 200 and (validate is None or validate(r))

        first = self._file_base or self._current
        r = self._fetch_from(first, path)
        if r is not None:
            if ok(r):
                self._file_base = first
            return r

        others = [c for c in self.candidates() if c != first]
        log.warning("Зеркало %s не отдало файл %s, пробую другие: %s", first, path, others)
        cancel = threading.Event()
        futures = {self._file_pool.submit(self._fetch_from, c, path, cancel): c for c in others}
        fallback = None
        for fut in as_completed(futures):
            r = fut.result()
            if r is None:
                continue
            if ok(r):
                cancel.set()
                base = futures[fut]
                if base != self._file_base:
                    log.warning("Файлы теперь скачиваю с зеркала %s", base)
                self._file_base = base
                return r
            fallback = fallback or r
        if fallback is not None:
            return fallback
        raise MirrorUnavailable(f"Ни одно зеркало не отдало {path}")

    # ---------- фоновая проверка ----------

    def start_background_check(self):
        def loop():
            while True:
                # На Tor проверяем чаще, чтобы быстрее вернуться на обычное зеркало
                time.sleep(min(self.check_interval, 120) if self.on_tor else self.check_interval)
                try:
                    self._refresh_remote_list()
                    if not self.try_leave_tor():
                        self.ensure_healthy()
                except MirrorUnavailable:
                    pass
                except Exception:
                    log.exception("Ошибка фоновой проверки зеркал")

        threading.Thread(target=loop, daemon=True, name="mirror-check").start()


def from_env():
    env = os.environ.get("FLIBUSTA_MIRRORS")
    onion_env = os.environ.get("FLIBUSTA_ONION_MIRRORS")
    return MirrorManager(
        mirrors=env.split(",") if env else None,
        onion_mirrors=onion_env.split(",") if onion_env else None,
        remote_list_url=os.environ.get(
            "MIRRORS_URL",
            "https://raw.githubusercontent.com/AlibekS/flibusta-bot/main/mirrors.txt",
        ),
        state_file=os.environ.get("MIRROR_STATE_FILE", "mirror_state.json"),
        tor_proxy=os.environ.get("TOR_PROXY") or None,
        # Флибуста бывает очень медленной (на проде поиск отвечал за 14 с и
        # дольше). Проверка не должна быть строже обычного запроса: иначе
        # медленная, но живая Флибуста признаётся «мёртвой», и бот на минуту
        # отвечает всем «библиотека недоступна».
        request_timeout=int(os.environ.get("FLIBUSTA_TIMEOUT", "30")),
        probe_timeout=int(os.environ.get("MIRROR_PROBE_TIMEOUT",
                                         os.environ.get("FLIBUSTA_TIMEOUT", "30"))),
        check_interval=int(os.environ.get("MIRROR_CHECK_INTERVAL", "600")),
        max_concurrency=int(os.environ.get("FLIBUSTA_MAX_CONCURRENCY", "6")),
        # Сколько ждать начала (и каждого следующего блока) файла, прежде чем
        # идти за ним на другое зеркало
        file_timeout=int(os.environ.get("FILE_TIMEOUT", "30")),
    )
