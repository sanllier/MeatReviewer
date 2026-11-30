# MeatReviewer

Ревью изменений Claude Code в браузере, как в GitHub PR. Ты смотришь дифф рабочего дерева, оставляешь комментарии к строкам, а Claude сразу получает их в свою сессию, правит код и отвечает в тредах.

Всё работает локально: сервер слушает только `127.0.0.1`, состояние лежит в `.git/meatreview/` и в коммиты не попадает.

## Установка

Нужен Node 18+ и git, других зависимостей нет. Установка одной командой:

```sh
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh                      # полная
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh -s -- --skill-only   # только скилл, в bin ничего
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh -s -- --uninstall    # удалить
```

Скрипт скачивает свежую версию и копирует программу в каталог скилла `~/.claude/skills/meatreview`. Обновиться можно той же командой, командой `meatreview update` или попросив Claude «обнови meatreview»: обновление ставится в том же режиме. Из клона то же самое делает `./install.sh` с теми же флагами.

| | Полная | Только скилл |
|---|---|---|
| Ревью в браузере, комментарии и ответы Claude | да | да |
| Команда `meatreview` в `~/.local/bin` (должен быть в `PATH`) | да | нет |
| Сессия Claude в браузере (`meatreview claude`, нужен `python3`) | да | нет |

В полном режиме `~/.local/bin/meatreview` — ссылка на установленную копию. Чтобы сменить режим, запусти скрипт с другим флагом.

## Использование

В Claude Code, в любом git-репозитории, скажи «открой ревью» или вызови `/meatreview`. Откроется браузер с диффом.

- Кликни «+» у строки (Shift+клик выделяет диапазон) и напиши комментарий.
- **Send now** отправляет комментарий сразу. **Add to batch** откладывает его в пачку, а **Send batch** отправляет всю пачку.
- Ответы Claude появляются в тредах. Закрывать разговоры можешь только ты, Claude может лишь предложить закрыть.

При полной установке запускай Claude через `meatreview claude` (или `meatreview claude --continue`) вместо `claude`. Тогда внизу страницы будет панель с консолью Claude, в которую можно писать.
