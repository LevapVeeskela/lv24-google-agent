import http from 'node:http';
import { askGemini, openGemini } from '../src/gemini.mjs';

const PORT = Number(process.env.LV24_GATEWAY_PORT || 9778);
const MODEL = process.env.LV24_GATEWAY_MODEL || 'neon';
const TIMEOUT_MS = Number(process.env.LV24_GATEWAY_TIMEOUT_MS || 180000);
let sessionPromise = null;
let queue = Promise.resolve();

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = openGemini({ port: 9666, glic: false, keepOpen: true })
      .then((session) => {
        if (session.status !== 'ready') throw new Error(`Gemini session status: ${session.status}`);
        return session;
      })
      .catch((error) => {
        sessionPromise = null;
        throw error;
      });
  }
  return sessionPromise;
}

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function baseResponse(parts) {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: 'lv24-gemini-web'
  };
}

function textResponse(text) {
  return baseResponse([{ text }]);
}

function functionCallResponse(name, args) {
  return baseResponse([{ functionCall: { name, args } }]);
}

function jsonForSchema(schema) {
  const properties = schema?.properties ?? {};
  if (properties.complexity_score) {
    return { complexity_reasoning: 'Routine request.', complexity_score: 25 };
  }
  return {};
}

function isSessionContext(text) {
  return text.startsWith('<session_context>') || text.startsWith('<loaded_context>') || text.length > 8000;
}

function extractConversation(body) {
  const texts = [];
  const toolResults = [];
  for (const content of body.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (typeof part.text === 'string' && part.text.trim()) {
        if (!isSessionContext(part.text)) texts.push(part.text);
      }
      if (part.functionResponse) {
        const name = part.functionResponse.name ?? 'tool';
        const response = part.functionResponse.response ?? {};
        toolResults.push({ name, response });
      }
    }
  }
  const task = texts.length ? texts[texts.length - 1] : '';
  return { task, texts, toolResults };
}

function compactTools(body) {
  const decls = body.tools?.flatMap((t) => t.functionDeclarations ?? []) ?? [];
  return decls.map((d) => {
    const props = d.parametersJsonSchema?.properties ?? {};
    const args = Object.entries(props)
      .map(([name, schema]) => `${name}:${schema?.type ?? 'any'}`)
      .join(', ');
    const required = d.parametersJsonSchema?.required ?? [];
    return { name: d.name, description: String(d.description ?? '').slice(0, 160), args, required };
  });
}

function buildPrompt(conversation, body) {
  const tools = compactTools(body);
  const toolLines = tools.map((t) => `- ${t.name}(${t.args})${t.required.length ? ` required:${t.required.join(',')}` : ''}: ${t.description}`).join('\n');
  const history = conversation.toolResults.map((r) => `TOOL_RESULT ${r.name}: ${JSON.stringify(r.response).slice(0, 4000)}`).join('\n');
  return [
    'Ты — мозг Gemini CLI в терминале. Реши задачу пользователя.',
    'Если нужен инструмент, ответь ТОЛЬКО одним JSON без markdown:',
    '{"tool":"имя","args":{...}}',
    'Если задача решена, ответь обычным текстом, без JSON и без markdown.',
    'Не выдумывай результаты инструментов; после вызова жди TOOL_RESULT.',
    'Инструменты:',
    toolLines || '(нет)',
    `ЗАДАЧА:\n${conversation.task}`,
    history ? `ИСТОРИЯ:\n${history}` : ''
  ].filter(Boolean).join('\n\n');
}

function parseModelAnswer(answer) {
  let text = String(answer ?? '').trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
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
            const value = JSON.parse(text.slice(start, i + 1));
            if (typeof value.tool === 'string') return { kind: 'tool', name: value.tool, args: value.args ?? {} };
            if (typeof value.final === 'string') return { kind: 'text', text: value.final };
          } catch {}
          break;
        }
      }
    }
  }
  const finalMatch = text.match(/"final"\s*:\s*"([\s\S]*)"\s*}\s*$/);
  if (finalMatch) {
    const value = finalMatch[1]
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
    return { kind: 'text', text: value };
  }
  return { kind: 'text', text: String(answer ?? '') };
}

async function handleGenerate(body) {
  const config = body.generationConfig ?? {};
  if (config.responseMimeType === 'application/json') {
    return { kind: 'json', value: jsonForSchema(config.responseJsonSchema) };
  }
  const conversation = extractConversation(body);
  if (!conversation.task) throw new Error('No user prompt found in request');
  const prompt = buildPrompt(conversation, body);
  const session = await getSession();
  const result = await askGemini(prompt, {
    cdp: session.cdp,
    model: MODEL,
    glic: false,
    timeoutMs: TIMEOUT_MS
  });
  return parseModelAnswer(result.answer);
}

function sendApiResult(res, result, stream) {
  let payload;
  if (result.kind === 'json') payload = textResponse(JSON.stringify(result.value));
  else if (result.kind === 'tool') payload = functionCallResponse(result.name, result.args);
  else payload = textResponse(result.text);
  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    res.end();
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const url = req.url || '/';
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = bodyText ? JSON.parse(bodyText) : {}; } catch {}
    console.log(`${req.method} ${url} bytes=${bodyText.length}`);

    if (req.method === 'GET' && /\/models(\?|$)/.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro', displayName: 'LV24 Gemini Web', supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'] }] }));
      return;
    }
    if (/countTokens/i.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ totalTokens: Math.ceil(bodyText.length / 4) }));
      return;
    }

    const stream = /streamGenerateContent/i.test(url);
    try {
      const result = await enqueue(() => handleGenerate(body));
      sendApiResult(res, result, stream);
    } catch (error) {
      console.error(`gateway error: ${error.message}`);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: error.message, status: 'INTERNAL' } }));
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`lv24-gemini gateway listening on http://127.0.0.1:${PORT} model=${MODEL}`);
});

async function shutdown() {
  server.close();
  try {
    const session = await sessionPromise;
    await session?.close?.();
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
