import { executeTool, TOOL_NAMES, redactDeep } from './tools.mjs';

const SYSTEM_PROMPT = `Ты — локальный компьютерный помощник. Ты можешь вызывать инструменты на этом компьютере.

Доступные инструменты:
- shell: {"command":"PowerShell-команда","timeoutMs":30000}
- read_file: {"path":"путь\\\\к\\\\файлу.txt"}
- write_file: {"path":"путь\\\\к\\\\файлу.txt","content":"..."}
- list_dir: {"path":"путь\\\\к\\\\папке"}
- open_url: {"url":"https://example.com"}

Правила:
1. На каждом шаге отвечай ТОЛЬКО одним JSON-объектом, без markdown и без пояснений.
2. Если нужен инструмент, ответь: {"tool":"имя","args":{...}}.
3. Когда задача выполнена, ответь: {"final":"краткий итог для пользователя"}.
4. Не выдумывай результаты инструментов. После вызова жди сообщение TOOL_RESULT.
5. Не выполняй деструктивные или необратимые действия без явной необходимости.
6. Если для задачи не хватает прав или данных, верни {"final":"..."} с объяснением.
7. read_file, write_file и list_dir работают только внутри рабочей папки. Пути с .. за её пределы и абсолютные пути снаружи будут отклонены. read_file не читает файлы больше 2 МиБ.
8. Аргументы проверяются строго: обязательные поля, типы, без лишних полей. Ошибка вернётся в TOOL_RESULT — исправь вызов.
9. shell — не песочница: команда выполняется с правами пользователя. Очевидно деструктивные команды (format, diskpart, Remove-Item -Recurse, rd /s /q, shutdown, reg delete, bcdedit и подобные) блокируются и вернут ошибку. Не пытайся обойти блокировку — объясни ситуацию пользователю.
10. shell, write_file и open_url требуют разрешения оператора (--yes); без него вернётся Confirmation required. open_url принимает только http(s) URL без встроенных учётных данных. timeoutMs ограничен диапазоном 1000–120000 мс.`;

function buildPrompt(task, history) {
  const header = `${SYSTEM_PROMPT}\n\nЗАДАЧА:\n${task}\n\nИСТОРИЯ:`;
  let body = history.length ? `\n${history.join('\n')}` : '\n(пока пусто)';
  const max = 7600;
  if (header.length + body.length > max) {
    const keep = Math.max(1000, max - header.length - 200);
    body = `\n...[история сокращена]...\n${body.slice(-keep)}`;
  }
  return `${header}${body}\n\nСледующий шаг (один JSON):`;
}

export function extractJson(text) {
  if (!text) return null;
  let value = text.trim();
  const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) value = fence[1].trim();
  const start = value.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < value.length; i += 1) {
    const ch = value[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(value.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export async function runAgent(task, options = {}) {
  const {
    askFn,
    yes = false,
    maxSteps = 6,
    cwd = process.cwd(),
    onStep = () => {},
    allowDestructive = false,
    allowOpen = false,
    auditLog = true
  } = options;
  if (typeof askFn !== 'function') throw new Error('runAgent requires askFn');
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error('runAgent: maxSteps must be a positive integer');
  }
  const history = [];
  let invalid = 0;

  for (let step = 1; step <= maxSteps; step += 1) {
    const prompt = buildPrompt(task, history);
    const result = await askFn(prompt);
    const text = result.answer;
    const call = extractJson(text);

    if (!call) {
      invalid += 1;
      history.push(`STEP ${step}: MODEL: ${text.slice(0, 1000)}`);
      if (invalid >= 2) {
        return { final: `Модель не вернула корректный JSON. Последний ответ: ${text.slice(0, 500)}`, steps: history, failed: true };
      }
      history.push('SYSTEM: Некорректный JSON. Ответь ровно одним JSON-объектом.');
      continue;
    }

    if (typeof call.final === 'string') {
      return { final: call.final, steps: history, failed: false };
    }

    if (!TOOL_NAMES.includes(call.tool)) {
      history.push(`STEP ${step}: MODEL: ${JSON.stringify(redactDeep(call))}\nSYSTEM: Неизвестный инструмент. Используй один из: ${TOOL_NAMES.join(', ')}.`);
      continue;
    }

    const rawArgs = call.args ?? {};
    const toolResult = await executeTool(
      { tool: call.tool, args: rawArgs },
      { yes, cwd, allowDestructive, allowOpen, auditLog }
    );
    const displayArgs = redactDeep(rawArgs);
    const record = {
      step,
      tool: call.tool,
      args: displayArgs,
      result: toolResult
    };
    onStep(record);
    history.push(
      `STEP ${step}: MODEL: ${JSON.stringify({ tool: call.tool, args: displayArgs })}\nTOOL_RESULT: ${JSON.stringify(toolResult)}`
    );
  }

  return {
    final: `Достигнут лимит шагов (${maxSteps}). Проверьте историю выполнения.`,
    steps: history,
    failed: true
  };
}
