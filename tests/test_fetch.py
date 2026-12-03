"""Скачивание файлов с запасными зеркалами (fetch_file).

Сценарий с прода: на flibusta.is поиск работает, а файл отдаёт 504 через
минуту; на flibusta.site файл скачивается сразу.
"""
import os
import sys
import tempfile
import threading
import unittest

import requests

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from mirrors import MirrorManager, MirrorUnavailable  # noqa: E402

IS, SITE, NET = "https://flibusta.is", "https://flibusta.site", "https://flibusta.net"


class Resp:
    def __init__(self, url, status=200, ctype="application/zip", body=b"BOOK"):
        self.url, self.status_code, self.content = url, status, body
        self.text = body.decode("utf-8", "replace")
        self.headers = {"content-type": ctype}
        self.closed = False

    def close(self):
        self.closed = True


class FakeSession:
    """routes: base -> ('file' | 'html' | 504 | 'timeout' | 'sslerror')"""

    def __init__(self, routes):
        self.headers, self.routes, self.calls = {}, routes, []
        self.lock = threading.Lock()

    def get(self, url, **kw):
        base = "/".join(url.split("/")[:3])
        with self.lock:
            self.calls.append(base)
        mode = self.routes.get(base, "timeout")
        if mode == "timeout":
            raise requests.ReadTimeout("read timed out")
        if mode == "sslerror":
            raise requests.exceptions.SSLError("bad cert")
        if mode == "html":
            return Resp(url, ctype="text/html", body=b"<html>blocked</html>")
        if mode == "file":
            return Resp(url)
        return Resp(url, status=mode, ctype="text/html", body=b"<html>504</html>")


def is_file(r):
    return "text/html" not in r.headers.get("content-type", "")


class FetchFileTest(unittest.TestCase):
    def make(self, routes):
        self.s = FakeSession(routes)
        return MirrorManager(mirrors=[IS, SITE, NET], session=self.s,
                             state_file=os.path.join(tempfile.mkdtemp(), "s.json"))

    def test_falls_back_and_remembers_mirror(self):
        m = self.make({IS: 504, SITE: "file", NET: "sslerror"})
        r = m.fetch_file("/b/1/fb2", validate=is_file)
        self.assertEqual(r.content, b"BOOK")
        self.assertEqual(m._file_base, SITE)
        self.assertEqual(m.base, IS, "основное зеркало для поиска не меняется")

        self.s.calls.clear()
        m.fetch_file("/b/2/epub", validate=is_file)
        self.assertEqual(self.s.calls, [SITE], "следующий файл сразу со «своего» зеркала")

    def test_hanging_mirror_falls_back(self):
        m = self.make({IS: "timeout", SITE: "file"})
        self.assertEqual(m.fetch_file("/b/1/fb2", validate=is_file).content, b"BOOK")

    def test_blocked_book_answer_returned_without_trying_others(self):
        m = self.make({IS: "html", SITE: "file"})
        r = m.fetch_file("/b/1/fb2", validate=is_file)
        self.assertFalse(is_file(r))
        self.assertEqual(self.s.calls, [IS])

    def test_prefers_real_file_over_html_among_others(self):
        m = self.make({IS: 504, SITE: "file", NET: "html"})
        self.assertTrue(is_file(m.fetch_file("/b/1/fb2", validate=is_file)))

    def test_html_returned_when_no_mirror_has_file(self):
        m = self.make({IS: 504, SITE: "html", NET: 503})
        self.assertFalse(is_file(m.fetch_file("/b/1/fb2", validate=is_file)))

    def test_all_down(self):
        m = self.make({IS: 504, SITE: "timeout", NET: "sslerror"})
        with self.assertRaises(MirrorUnavailable):
            m.fetch_file("/b/1/fb2", validate=is_file)

    def test_does_not_probe_or_failover_main_mirror(self):
        m = self.make({IS: 504, SITE: "file"})
        m.probe = m.failover = lambda *a, **k: self.fail("не должен проверять зеркала")
        m.fetch_file("/b/1/fb2", validate=is_file)


if __name__ == "__main__":
    unittest.main()
