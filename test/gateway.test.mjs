import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GEMINI_APP_URL,
  buildApiResponse,
  buildPrompt,
  formatSse,
  jsonForSchema,
  parseModelAnswers,
  planPrompt,
  resetChat,
  serializeTools,
  serializeTranscript,
  systemText,
  transcriptRecords
} from '../gateway/server.mjs';

const READ_FILE = {
  functionDeclarations: [
    {
      name: 'read_file',
      description: 'Read a file from disk.',
      parametersJsonSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  ]
};

test('systemText returns the full string or joined parts', () => {
  assert.equal(systemText({ systemInstruction: 'plain system' }), 'plain system');
  assert.equal(
    systemText({ systemInstruction: { role: 'system', parts: [{ text: 'first' }, { text: 'second' }] } }),
    'first\nsecond'
  );
  assert.equal(systemText({}), '');
});

test('prompt keeps the full system instruction, including long session context', () => {
  const long = `<session_context>${'s'.repeat(12000)}</session_context>`;
  const body = { systemInstruction: { parts: [{ text: long }] }, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const prompt = buildPrompt(body);
  assert.equal(typeof prompt, 'string');
  assert.ok(prompt.includes(long));
  assert.ok(prompt.indexOf('<system>') < prompt.indexOf('<tools>'));
  assert.ok(prompt.indexOf('<tools>') < prompt.indexOf('<transcript>'));
  assert.ok(prompt.indexOf('<transcript>') < prompt.indexOf('<output_contract>'));
  assert.ok(prompt.includes('{"tool_calls":[{"name":"TOOL_NAME","args":{}}]}'));
  assert.ok(prompt.includes('{"final":"..."}'));
});

test('transcript keeps order, full text and full tool payloads', () => {
  const bigResponse = { content: 'r'.repeat(5000) };
  const contents = [
    { role: 'user', parts: [{ text: 'first request' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_7', name: 'read_file', args: { path: 'a.txt' } } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_7', name: 'read_file', response: bigResponse } }] },
    { role: 'model', parts: [{ text: 'working on it' }] }
  ];
  const text = serializeTranscript(contents);
  const order = [
    text.indexOf('USER: first request'),
    text.indexOf('CALL read_file call_7'),
    text.indexOf('RESULT read_file call_7'),
    text.indexOf('MODEL: working on it')
  ];
  assert.ok(order.every((index) => index >= 0), text);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(text.includes('r'.repeat(5000)));
  assert.ok(text.includes('{"path":"a.txt"}'));
});

test('transcript keeps unknown parts as compact JSON', () => {
  const text = serializeTranscript([{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }]);
  assert.equal(text, 'USER: RAW {"inlineData":{"mimeType":"image/png","data":"AAAA"}}');
});

test('serializeTools keeps the full name, description and compact schema', () => {
  const description = `D${'e'.repeat(400)}`;
  const text = serializeTools({
    tools: [
      {
        functionDeclarations: [
          {
            name: 'search_web',
            description,
            parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
          }
        ]
      }
    ]
  });
  assert.ok(text.includes('### search_web'));
  assert.ok(text.includes(description));
  assert.ok(text.includes('parameters: {"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}'));
});

test('parser accepts tool_calls with several calls', () => {
  const parsed = parseModelAnswers(
    '{"tool_calls":[{"name":"read_file","args":{"path":"a"}},{"name":"read_file","args":{"path":"b"}}]}',
    ['read_file']
  );
  assert.deepEqual(parsed, { calls: [{ name: 'read_file', args: { path: 'a' } }, { name: 'read_file', args: { path: 'b' } }] });
});

test('parser accepts fenced JSON, a bare array and legacy tool calls', () => {
  assert.deepEqual(parseModelAnswers('```json\n{"tool_calls":[{"name":"read_file","args":{"path":"f"}}]}\n```', ['read_file']), {
    calls: [{ name: 'read_file', args: { path: 'f' } }]
  });
  assert.deepEqual(parseModelAnswers('[{"name":"read_file","args":{"path":"g"}}]', ['read_file']), {
    calls: [{ name: 'read_file', args: { path: 'g' } }]
  });
  assert.deepEqual(parseModelAnswers('{"tool":"read_file","args":{"path":"h"}}', ['read_file']), {
    calls: [{ name: 'read_file', args: { path: 'h' } }]
  });
});

test('parser accepts JSONL and several brace-balanced objects', () => {
  const jsonl = '{"tool":"read_file","args":{"path":"a"}}\n{"tool":"read_file","args":{"path":"b"}}';
  assert.deepEqual(parseModelAnswers(jsonl, ['read_file']).calls.map((call) => call.args.path), ['a', 'b']);
  const prose = 'First {"tool_calls":[{"name":"read_file","args":{"path":"c"}}]} then {"final":"done"}';
  assert.deepEqual(parseModelAnswers(prose, ['read_file']).calls.map((call) => call.args.path), ['c']);
});

test('parser unwraps a final answer', () => {
  assert.deepEqual(parseModelAnswers('{"final":"all done"}', ['read_file']), { text: 'all done' });
});

test('parser decodes string args', () => {
  const parsed = parseModelAnswers('{"tool":"read_file","args":"{\\"path\\":\\"i\\"}"}', ['read_file']);
  assert.deepEqual(parsed, { calls: [{ name: 'read_file', args: { path: 'i' } }] });
});

test('parser repairs Windows backslashes in a tool call', () => {
  const raw =
    '{"tool_calls":[{"name":"list_directory","args":{"dir_path":"C:\\0project\\lv24-google-agent\\main"}}]}';
  assert.deepEqual(parseModelAnswers(raw, ['list_directory']), {
    calls: [{ name: 'list_directory', args: { dir_path: 'C:\\0project\\lv24-google-agent\\main' } }]
  });
});

test('parser repairs a raw newline inside a string argument', () => {
  const raw = '{"tool_calls":[{"name":"write_file","args":{"content":"line one\nline two"}}]}';
  assert.deepEqual(parseModelAnswers(raw, ['write_file']), {
    calls: [{ name: 'write_file', args: { content: 'line one\nline two' } }]
  });
});

test('parser keeps valid escapes unchanged', () => {
  const raw = '{"tool":"write_file","args":{"content":"a\\nb say \\"hi\\""}}';
  assert.deepEqual(parseModelAnswers(raw, ['write_file']), {
    calls: [{ name: 'write_file', args: { content: 'a\nb say "hi"' } }]
  });
});

test('parser keeps invalid non-JSON text as text', () => {
  const raw = 'Not JSON: {"broken": [1, 2';
  assert.deepEqual(parseModelAnswers(raw, ['list_directory']), { text: raw });
});

test('parser falls back to text for an undeclared tool with repaired JSON', () => {
  const raw = '{"tool_calls":[{"name":"delete_repo","args":{"path":"C:\\0project"}}]}';
  assert.deepEqual(parseModelAnswers(raw, ['list_directory']), { text: raw });
});

test('parser falls back to text for malformed JSON', () => {
  const raw = '{"tool_calls":[{"name":"read_file","args":{"path":"a"';
  assert.deepEqual(parseModelAnswers(raw, ['read_file']), { text: raw });
});

test('parser falls back to text when the tool is not declared', () => {
  const raw = '{"tool_calls":[{"name":"delete_repo","args":{}}]}';
  assert.deepEqual(parseModelAnswers(raw, ['read_file']), { text: raw });
});

test('parser ignores an unrelated JSON literal in a text reply', () => {
  const raw = 'The config is {"debug":true} and nothing else.';
  assert.deepEqual(parseModelAnswers(raw, ['read_file']), { text: raw });
});

test('function calls are emitted as one candidate with unique ids', () => {
  const payload = buildApiResponse({
    kind: 'calls',
    calls: [
      { name: 'read_file', args: { path: 'a' } },
      { name: 'read_file', args: { path: 'b' } }
    ]
  });
  assert.equal(payload.candidates.length, 1);
  const candidate = payload.candidates[0];
  assert.equal(candidate.finishReason, 'STOP');
  assert.deepEqual(
    candidate.content.parts.map((part) => part.functionCall.id),
    ['call_0', 'call_1']
  );
  assert.deepEqual(
    candidate.content.parts.map((part) => part.functionCall.name),
    ['read_file', 'read_file']
  );
  assert.equal(new Set(candidate.content.parts.map((part) => part.functionCall.id)).size, 2);
});

test('SSE framing sends exactly one event', () => {
  const sse = formatSse(buildApiResponse({ kind: 'text', text: 'hello' }));
  assert.equal(sse.match(/^data: /gm).length, 1);
  assert.ok(sse.endsWith('\n\n'));
  assert.deepEqual(JSON.parse(sse.slice('data: '.length)).candidates[0].content.parts, [{ text: 'hello' }]);
});

test('classifier schema is answered locally with valid values', () => {
  const value = jsonForSchema({
    type: 'object',
    required: ['complexity_score', 'complexity_reasoning'],
    properties: {
      complexity_score: { type: 'integer' },
      complexity_reasoning: { type: 'string' },
      mode: { type: 'string', enum: ['fast', 'deep'] },
      confident: { type: 'boolean' },
      notes: { type: 'array', items: { type: 'string' } }
    }
  });
  assert.deepEqual(value, {
    complexity_score: 25,
    complexity_reasoning: 'Routine request.',
    mode: 'fast',
    confident: false,
    notes: ['']
  });
  assert.deepEqual(jsonForSchema({ type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } }), {
    answer: ''
  });
  assert.deepEqual(jsonForSchema({ type: 'OBJECT', properties: { answer: { type: 'STRING' } } }), { answer: '' });
});

test('budget degrades oldest tool results to 2000 chars first', () => {
  const body = {
    systemInstruction: { parts: [{ text: 'S'.repeat(3000) }] },
    tools: [READ_FILE],
    contents: [
      { role: 'user', parts: [{ text: 'old request OLD_MARKER' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_0', name: 'read_file', args: { path: 'a.txt' } } }] },
      {
        role: 'user',
        parts: [{ functionResponse: { id: 'call_0', name: 'read_file', response: { payload: 'r'.repeat(6000) } } }]
      },
      { role: 'user', parts: [{ text: 'latest LATEST_MARKER' }] }
    ]
  };
  const { prompt, stats } = planPrompt(body, { maxChars: 7000 });
  assert.ok(stats.resultsTrimmed >= 1);
  assert.equal(stats.turnsDropped, 0);
  assert.ok(prompt.length <= 7000, `prompt ${prompt.length}`);
  assert.ok(prompt.includes('r'.repeat(1900)));
  assert.ok(!prompt.includes('r'.repeat(1990)));
  assert.ok(prompt.includes('LATEST_MARKER'));
});

test('budget drops oldest turns before shortening tools', () => {
  const contents = [];
  for (let i = 0; i < 6; i += 1) contents.push({ role: 'user', parts: [{ text: `turn ${i} ${'t'.repeat(200)}` }] });
  const { prompt, stats } = planPrompt({ systemInstruction: 'sys', contents }, { maxChars: 1300 });
  assert.ok(stats.turnsDropped >= 1);
  assert.equal(stats.toolsShortened, 0);
  assert.ok(prompt.length <= 1300, `prompt ${prompt.length}`);
  assert.ok(prompt.includes('turn 5 '));
  assert.ok(!prompt.includes('turn 0 '));
});

test('LV24_GATEWAY_MAX_CHARS overrides the default budget when maxChars is omitted', () => {
  const previous = process.env.LV24_GATEWAY_MAX_CHARS;
  process.env.LV24_GATEWAY_MAX_CHARS = '1300';
  try {
    const contents = [];
    for (let i = 0; i < 6; i += 1) contents.push({ role: 'user', parts: [{ text: `turn ${i} ${'t'.repeat(200)}` }] });
    const { prompt, stats } = planPrompt({ systemInstruction: 'sys', contents });
    assert.equal(stats.maxChars, 1300);
    assert.ok(stats.turnsDropped >= 1);
    assert.ok(prompt.length <= 1300, `prompt ${prompt.length}`);
  } finally {
    if (previous === undefined) delete process.env.LV24_GATEWAY_MAX_CHARS;
    else process.env.LV24_GATEWAY_MAX_CHARS = previous;
  }
});

test('budget shortens tool descriptions to 200 chars last', () => {
  const body = {
    systemInstruction: 'sys',
    tools: [
      {
        functionDeclarations: [
          {
            name: 'search_web',
            description: 'D'.repeat(5000),
            parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' } } }
          }
        ]
      }
    ],
    contents: [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi' }] }
    ]
  };
  const { prompt, stats } = planPrompt(body, { maxChars: 1500 });
  assert.equal(stats.toolsShortened, 1);
  assert.ok(prompt.length <= 1500, `prompt ${prompt.length}`);
  assert.ok(prompt.includes('...[truncated]'));
  assert.ok(!prompt.includes('D'.repeat(1000)));
});

test('budget never cuts the system block', () => {
  const system = 'SYSTEM_BLOCK '.repeat(500);
  const { prompt, stats } = planPrompt(
    { systemInstruction: system, contents: [{ role: 'user', parts: [{ text: 'question' }] }] },
    { maxChars: 500 }
  );
  assert.ok(prompt.includes(system));
  assert.equal(stats.overBudget, true);
  assert.equal(stats.turnsDropped, 0);
});

test('transcriptRecords keeps roles and part kinds', () => {
  const records = transcriptRecords([
    { role: 'user', parts: [{ text: 'hello' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { path: 'x' } } }] }
  ]);
  assert.deepEqual(
    records.map((record) => [record.role, record.kind]),
    [
      ['user', 'text'],
      ['model', 'call']
    ]
  );
});

test('resetChat navigates to a fresh app page and waits for the composer', async () => {
  const calls = [];
  const ready = { found: true, editable: true, visible: true, focused: true, hasFocus: true, visibility: 'visible' };
  const session = {
    cdp: {
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === 'Runtime.evaluate') return { result: { value: ready } };
        return {};
      }
    }
  };
  const outcome = await resetChat(session, { timeoutMs: 1000, pollMs: 1 });
  assert.equal(outcome.reset, true);
  assert.equal(calls[0].method, 'Page.navigate');
  assert.equal(calls[0].params.url, GEMINI_APP_URL);
  assert.equal(calls[0].params.url, 'https://gemini.google.com/app');
});

test('resetChat resolves without throwing when the composer never appears', async () => {
  const session = {
    cdp: {
      call: async (method) => {
        if (method === 'Runtime.evaluate') return { result: { value: { found: false, visibility: 'hidden' } } };
        return {};
      }
    }
  };
  const outcome = await resetChat(session, { timeoutMs: 0 });
  assert.equal(outcome.reset, false);
  assert.equal(outcome.reason, 'composer-not-ready');
});
