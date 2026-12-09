import { executeTool, TOOL_NAMES } from './tools.mjs';

const SYSTEM_PROMPT = `Ты — локальный компьютерный помощник. Ты можешь вызывать инструменты на этом компьютере.

Доступные инструменты:
- shell: {"command":"PowerShell-команда","timeoutMs":30000}
- read_file: {"path":"C:\\\\path\\\\file.txt"}
- write_file: {"path":"C:\\\\path\\\\file.txt","content":"..."}
- list_dir: {"path":"C:\\\\path"}
- open_url: {"url":"https://example.com"}

Правила:
1. На каждом шаге отвечай ТОЛЬКО одним JSON-объектом, без markdown и без пояснений.
2. Если нужен инструмент, ответь: {"tool":"имя","args":{...}}.
3. Когда задача выполнена, ответь: {"final":"краткий итог для пользователя"}.
4. Не выдумывай результаты инструментов. После вызова жди сообщение TOOL_RESULT.
5. Не выполняй деструктивные или необратимые действия без явной необходимости.
6. Если для задачи не хватает прав или данных, верни {"final":"..."} с объяснением.`;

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
    onStep = () => {}
  } = options;
  if (typeof askFn !== 'function') throw new Error('runAgent requires askFn');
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
      history.push(`STEP ${step}: MODEL: ${JSON.stringify(call)}\nSYSTEM: Неизвестный инструмент. Используй один из: ${TOOL_NAMES.join(', ')}.`);
      continue;
    }

    const toolResult = await executeTool(call, { yes, cwd });
    const record = {
      step,
      tool: call.tool,
      args: call.args ?? {},
      result: toolResult
    };
    onStep(record);
    history.push(
      `STEP ${step}: MODEL: ${JSON.stringify({ tool: call.tool, args: call.args ?? {} })}\nTOOL_RESULT: ${JSON.stringify(toolResult)}`
    );
  }

  return {
    final: `Достигнут лимит шагов (${maxSteps}). Проверьте историю выполнения.`,
    steps: history,
    failed: true
  };
}
