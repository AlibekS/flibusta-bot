# Бот для поиска книг на Флибусте

В репозитории две версии одного бота:

| Где | На чём | Где работает |
|---|---|---|
| `tgcloud/` | JavaScript | [Telegram Serverless](https://core.telegram.org/bots/serverless), сервер не нужен |
| `bot.py`, `mirrors.py`, `Dockerfile` | Python | Render или любой Docker-хостинг |

Одновременно может работать только одна.

## Перенос на Telegram Serverless

1. В [@BotFather](https://t.me/BotFather) откройте бота → **Serverless** → включите.
   Там же: **CLI Access** → скопируйте **Access token** вида `app123:…`
   (это не токен бота).
2. В GitHub: **Settings → Secrets and variables → Actions → New repository secret**,
   имя `TGCLOUD_TOKEN`, значение — скопированный токен.
3. На Render остановите сервис (**Suspend**), но пока не удаляйте.
4. В GitHub: **Actions → Публикация в Telegram → Run workflow**.
5. Проверьте в боте поиск и скачивание EPUB: файл должен открываться.

Публикация заменяет всё, что лежит в разделе Serverless этого бота.

С компьютера то же самое: `npm ci`, `npx tgcloud login`, `npx tgcloud push`.

### Вернуться на Render

Выключите Serverless в @BotFather, откройте в браузере
`https://api.telegram.org/bot<ТОКЕН_БОТА>/deleteWebhook` и запустите сервис на Render.

## Чем версия для Telegram отличается

- Нет Tor: если закрыты все обычные зеркала, запасного пути через `.onion` нет.
- Файлы до 30 МБ (предел платформы), а не до 50.
- Настройки лежат в `tgcloud/lib/config.js`, а не в переменных окружения.
- Зеркала по-прежнему добавляются в `mirrors.txt` без публикации.

## Тесты

```sh
npm test                             # tgcloud/
python -m unittest discover tests    # Python-версия
```
