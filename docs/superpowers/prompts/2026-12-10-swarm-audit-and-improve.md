# Swarm task: audit and improve lv24-google-agent

Проект: `C:\0project\lv24-google-agent` (текущий checkout `main`, дерево чистое).

## Что уже работает

`lv24-gemini` — vendored Gemini CLI + локальный gateway к Gemini web. Один чат на сессию, отдельный чат на субагента, `/swarm`, `/review`, MCP (brain/engram/context7/codegraph), 15 superpowers-скиллов, модели `lv24-auto/hydrogen/neon/flash`, 314 тестов.

## Цель

Найти реальные пробелы и баги в текущей реализации и внести **2-4 минимальных безопасных улучшения с тестами**. Не рефакторить ради рефакторинга, не менять архитектуру без доказательств, не трогать стиль ради стиля.

## Фаза 1 — read-only аудит (3 пакета в одном turn)

- **P1 — `gateway/server.mjs`:** chat store, readiness/delta, model resolver, FIFO-очередь, error paths, 100K budget, classifier. Ищи: потеря контекста, гонки, неверные fallback, утечки состояния, необработанные ответы.
- **P2 — `bin/lv24-gemini.mjs` + `profiles/lv24/.gemini`:** session header, reuse gateway, modelDefinitions, agents/commands, sync, MCP allowlists. Ищи: неверный session id, конфликты при повторном запуске, потерянные настройки, невалидный frontmatter.
- **P3 — `src/gemini.mjs` + `scripts/` + `test/`:** edge cases web-бэкенда, smoke/live-покрытие, хрупкие DOM-ожидания, тесты, которые не ловят регрессии.

Каждый отчёт: severity (Blocker/Important/Minor/INFO), `file:line`, доказательство, предлагаемый фикс, оценка риска. Без правок в этой фазе.

## Фаза 2 — доработка (после отчётов)

- Выбери **2-4 low-risk фикса**; одна проблема = один пакет, зоны файлов не пересекаются.
- Вызови `invoke_agent` **по одному на пакет в ОДНОМ ответе** (same-turn fan-out).
- Воркер: только своя зона; без `git commit/push`, без новых зависимостей, без секретов, без scope creep; targeted tests; отчёт ≤15 строк.
- Родитель: проверь diff, смержи, прогони `npm test` и `node scripts/launcher-smoke.mjs`; проверь, что chat continuity и model selection не сломаны.

## Ограничения

- Не менять `C:\0project\lv24-desktop-commander-mcp`.
- Не менять vendored `gemini-cli/` без необходимости.
- Не устанавливать `basic-memory`, не включать Glic.
- Не коммитить — коммит делает владелец после ревью.
- Не отправлять секреты, токены, cookies или конфиденциальный код в Gemini web.

## Приёмка

- Findings с evidence.
- 2-4 фикса с тестами; `npm test` 314+ зелёные; launcher smoke 6/6.
- Живой tool-loop остаётся в одном чате; новый запуск — новый чат.
- Итоговая таблица: пакет → статус → файлы → тесты → риски.
