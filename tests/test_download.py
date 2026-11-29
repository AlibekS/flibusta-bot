"""Выбор формата и скачивание: заблокированные книги, реальные форматы, повторные клики."""
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("BOT_TOKEN", "123:test")
os.environ["MIRRORS_URL"] = ""
os.environ["MIRROR_STATE_FILE"] = os.path.join(tempfile.mkdtemp(), "s.json")
import bot  # noqa: E402

BASE = "https://flibusta.test"

OK_PAGE = """<html><body><div id="main"><h1>Книга</h1>
<a href="/b/100/read">(читать)</a> <a href="/b/100/fb2">(fb2)</a> -
<a href="/b/100/epub">(epub)</a> - <a href="/b/100/mobi">(mobi)</a>
<a href="/b/100/download">(скачать pdf)</a></div></body></html>"""
BLOCKED_PAGE = """<html><body><div id="main"><h1>Книга</h1>
<a href="/b/200">Книга</a> Доступ к книге ограничен по требованию правообладателя
</div></body></html>"""


class Resp:
    def __init__(self, url, text, ctype="text/html", status=200, content=None):
        self.url, self.text, self.status_code = url, text, status
        self.content = content if content is not None else text.encode()
        self.headers = {"content-type": ctype}


class FakeSession:
    def __init__(self):
        self.headers = {}

    def get(self, url, **kw):
        path = url[len(BASE):]
        if path.startswith("/opds"):
            return Resp(url, '<feed xmlns:opds="x"></feed>', "application/atom+xml")
        if path == "/b/100":
            return Resp(url, OK_PAGE)
        if path == "/b/200":
            return Resp(url, BLOCKED_PAGE)
        if path == "/b/100/epub":
            return Resp(url, "", "application/epub+zip", content=b"EPUB")
        if path.startswith("/b/200/"):
            return Resp(url, BLOCKED_PAGE)
        return Resp(url, "not found", status=404)


def call(data):
    return SimpleNamespace(id="1", data=data, message=SimpleNamespace(chat=SimpleNamespace(id=7)))


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.fl = bot.mirrors.MirrorManager(mirrors=[BASE], session=FakeSession(),
                                            state_file=os.environ["MIRROR_STATE_FILE"])
        bot.formats_cache._data.clear()
        bot.file_id_cache._data.clear()
        patches = [mock.patch.object(bot, "flibusta", self.fl)]
        for name in ("answer_callback_query", "send_chat_action", "send_message", "send_document"):
            patches.append(mock.patch.object(bot.bot, name))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_formats_from_page(self):
        self.assertEqual(bot.get_book_formats("100"), ["epub", "fb2", "mobi", "download"])
        self.assertEqual(bot.get_book_formats("200"), [])

    def test_select_blocked_book(self):
        bot.callback_book_select(call("book_200"))
        text = bot.bot.send_message.call_args[0][1]
        self.assertIn("недоступна для скачивания", text)
        self.assertIsNone(bot.bot.send_message.call_args[1].get("reply_markup"))

    def test_select_ok_book_shows_real_formats(self):
        bot.callback_book_select(call("book_100"))
        markup = bot.bot.send_message.call_args[1]["reply_markup"]
        datas = [b.callback_data for row in markup.keyboard for b in row]
        self.assertEqual(datas, ["dl_100_epub", "dl_100_fb2", "dl_100_mobi", "dl_100_download"])

    def test_download_ok(self):
        bot.bot.send_document.return_value = SimpleNamespace(document=SimpleNamespace(file_id="F"))
        bot.callback_download(call("dl_100_epub"))
        bot.bot.send_document.assert_called_once()
        self.assertEqual(bot.file_id_cache.get(("100", "epub")), "F")

    def test_download_blocked_says_blocked(self):
        bot.callback_download(call("dl_200_epub"))
        self.assertIn("недоступна для скачивания", bot.bot.send_message.call_args[0][1])

    def test_repeat_click_ignored(self):
        bot._downloads_in_progress.add((7, "100", "epub"))
        try:
            bot.callback_download(call("dl_100_epub"))
        finally:
            bot._downloads_in_progress.clear()
        bot.bot.send_document.assert_not_called()


if __name__ == "__main__":
    unittest.main()
