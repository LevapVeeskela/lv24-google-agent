import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import {
  CHAT_STORE_LIMIT,
  GEMINI_APP_URL,
  buildApiResponse,
  buildDeltaPrompt,
  buildPrompt,
  chatStoreGet,
  chatStoreSet,
  conversationKey,
  createGatewayServer,
  firstUserText,
  firstUserTextFromRecords,
  formatSse,
  historyProbeExpression,
  isPrefixExtension,
  jsonForSchema,
  mergeUserQueries,
  modelSelectionOrThrow,
  modelsPayload,
  navigationProbeExpression,
  normalizeChatUrl,
  openChat,
  parseModelAnswers,
  planPrompt,
  readUserQueryCount,
  requestedModelFromUrl,
  resetChat,
  resolveContinueUrl,
  resolveModelSelection,
  serializeTools,
  serializeTranscript,
  sessionIdFromHeaders,
  startServer,
  subagentConversationKey,
  systemText,
  thinkingLevelFromBody,
  thinkingLevelToModel,
  transcriptRecords,
  updateChatEntry,
  waitForHistoryRender,
  waitForNavigation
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

test('startServer logs a listen error and exits non-zero when the port is taken', async () => {
  const blocker = http.createServer(() => {});
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const originalExit = process.exit;
  const originalError = console.error;
  const exits = [];
  const logs = [];
  process.exit = (code) => {
    exits.push(code);
  };
  console.error = (line) => logs.push(String(line));
  try {
    startServer({ port, host: '127.0.0.1' });
    for (let i = 0; i < 100 && exits.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    process.exit = originalExit;
    console.error = originalError;
    await new Promise((resolve) => blocker.close(resolve));
  }
  assert.deepEqual(exits, [1]);
  assert.ok(logs.some((line) => line.startsWith('gateway listen error: EADDRINUSE')), logs.join('\n'));
});

test('session header takes the last comma-joined value', () => {
  assert.equal(sessionIdFromHeaders({ 'x-lv24-session': 'session-1' }), 'session-1');
  assert.equal(sessionIdFromHeaders({ 'x-lv24-session': '  padded  ' }), 'padded');
  assert.equal(sessionIdFromHeaders({ 'x-lv24-session': ['first', 'second'] }), 'second');
  assert.equal(sessionIdFromHeaders({ 'x-lv24-session': 'existing, session-2 , ' }), 'session-2');
  assert.equal(sessionIdFromHeaders({ 'x-lv24-session': '   ' }), 'default');
  assert.equal(sessionIdFromHeaders({}), 'default');
  assert.equal(sessionIdFromHeaders(null), 'default');
});

test('main agent gets one key per session, subagents get one per task', () => {
  const main = {
    systemInstruction: { parts: [{ text: 'You are Gemini CLI, the main agent.' }] },
    contents: [{ role: 'user', parts: [{ text: 'do the main task' }] }]
  };
  assert.equal(conversationKey(main, 's1'), 's1|main');
  assert.equal(conversationKey(main, ''), 'default|main');

  const subagent = (system, task) => ({
    systemInstruction: { parts: [{ text: system }] },
    contents: [
      { role: 'user', parts: [{ text: task }] },
      { role: 'model', parts: [{ text: 'working' }] }
    ]
  });
  const system = `You are a codebase investigator. ${'x'.repeat(400)}`;
  const key = conversationKey(subagent(system, 'find the parser'), 's1');
  assert.match(key, /^s1\|[0-9a-f]{40}:[0-9a-f]{40}$/);
  assert.equal(key, conversationKey(subagent(system, 'find the parser'), 's1'));
  assert.notEqual(key, conversationKey(subagent(system, 'find the gateway'), 's1'));
  assert.notEqual(key, conversationKey(subagent(system, 'find the parser'), 's2'));
  assert.equal(
    key,
    `s1|${createHash('sha1').update(system.slice(0, 200), 'utf8').digest('hex')}:${createHash('sha1')
      .update('find the parser', 'utf8')
      .digest('hex')}`
  );
  assert.equal(
    conversationKey(subagent('other system', 'find the parser'), 's1').split('|')[1].split(':')[0],
    createHash('sha1').update('other system', 'utf8').digest('hex')
  );
});

test('only the system prefix matters for the subagent key', () => {
  const contents = [{ role: 'user', parts: [{ text: 'task' }] }];
  const base = `You are an investigator. ${'x'.repeat(300)}`;
  const body = (system) => ({ systemInstruction: { parts: [{ text: system }] }, contents });
  assert.equal(subagentConversationKey(body(base)), subagentConversationKey(body(`${base} tail ignored`)));
  assert.equal(firstUserText(contents), 'task');
  assert.equal(firstUserText([{ role: 'model', parts: [{ text: 'no' }] }, ...contents]), 'task');
});

test('isPrefixExtension accepts only a strict JSON prefix extension', () => {
  const first = [
    { role: 'user', kind: 'text', text: 'hello' },
    { role: 'model', kind: 'call', name: 'read_file', id: 'c1', payload: '{}' }
  ];
  assert.equal(isPrefixExtension(first, [...first, { role: 'user', kind: 'result', name: 'read_file', id: 'c1', payload: '{"ok":true}' }]), true);
  assert.equal(isPrefixExtension(first, first), false);
  assert.equal(isPrefixExtension(first, [...first, { role: 'user', kind: 'text', text: 'next' }]), true);
  const changed = [{ ...first[0], text: 'changed' }, first[1]];
  assert.equal(isPrefixExtension(first, [...changed, { role: 'user', kind: 'text', text: 'next' }]), false);
  assert.equal(isPrefixExtension([], [...first]), false);
  assert.equal(isPrefixExtension(first, [{ ...first[0] }, first[1], { role: 'user', kind: 'text', text: 'next' }]), true);
});

test('delta prompt carries only the appended transcript and the contract', () => {
  const delta = [{ role: 'user', kind: 'result', name: 'read_file', id: 'c1', payload: '{"text":"ok"}' }];
  const prompt = buildDeltaPrompt(delta);
  assert.ok(prompt.startsWith('<continue>'));
  assert.ok(prompt.includes('RESULT read_file c1 {"text":"ok"}'));
  assert.ok(prompt.includes('<output_contract>'));
  assert.ok(prompt.includes('already in this chat'));
  assert.ok(!prompt.includes('<system>'));
  assert.ok(!prompt.includes('<tools>'));
});

test('chat URL normalization accepts only /app/<hex>', () => {
  const hex = 'abcdef0123456789abcdef0123456789';
  assert.equal(normalizeChatUrl(`https://gemini.google.com/app/${hex}`), `https://gemini.google.com/app/${hex}`);
  assert.equal(normalizeChatUrl(`https://gemini.google.com/app/${hex}?hl=ru#top`), `https://gemini.google.com/app/${hex}`);
  assert.equal(normalizeChatUrl(`/app/${hex}`), `https://gemini.google.com/app/${hex}`);
  assert.equal(normalizeChatUrl('https://gemini.google.com/app'), null);
  assert.equal(normalizeChatUrl('https://gemini.google.com/u/0/app/' + hex), null);
  assert.equal(normalizeChatUrl('https://gemini.google.com/app/not-hex'), null);
  assert.equal(normalizeChatUrl(`https://example.com/app/${hex}`), null);
  assert.equal(normalizeChatUrl(''), null);
  assert.equal(normalizeChatUrl(null), null);
});

test('model name is parsed from the request URL', () => {
  assert.equal(requestedModelFromUrl('/v1beta/models/lv24-neon:generateContent?key=x'), 'lv24-neon');
  assert.equal(requestedModelFromUrl('/v1beta/models/lv24-hydrogen:streamGenerateContent?alt=sse'), 'lv24-hydrogen');
  assert.equal(requestedModelFromUrl('/v1beta/models'), null);
  assert.equal(requestedModelFromUrl('/v1beta/models?key=x'), null);
  assert.equal(requestedModelFromUrl('/v1beta/models/lv24-flash:countTokens'), 'lv24-flash');
});

test('thinking level maps to the web model proxy', () => {
  assert.equal(thinkingLevelToModel('HIGH'), 'neon');
  assert.equal(thinkingLevelToModel('low'), 'hydrogen');
  assert.equal(thinkingLevelToModel('Medium'), 'hydrogen');
  assert.equal(thinkingLevelToModel('off'), null);
  assert.equal(
    thinkingLevelFromBody({ generationConfig: { thinkingConfig: { thinkingLevel: 'high' } } }),
    'HIGH'
  );
  assert.equal(thinkingLevelFromBody({}), null);
});

test('model resolver follows request > env > thinking > default', () => {
  assert.deepEqual(resolveModelSelection({ requested: 'lv24-auto' }), { alias: 'auto', source: 'request' });
  assert.deepEqual(resolveModelSelection({ requested: 'lv24-neon', thinkingLevel: 'HIGH' }), {
    alias: 'neon',
    source: 'request'
  });
  assert.deepEqual(resolveModelSelection({ requested: 'lv24-flash', thinkingLevel: 'LOW' }), {
    alias: 'flash',
    source: 'request'
  });
  assert.deepEqual(resolveModelSelection({ envModel: 'lv24-hydrogen' }), { alias: 'hydrogen', source: 'env' });
  assert.deepEqual(resolveModelSelection({ envModel: 'hydrogen', thinkingLevel: 'HIGH' }), {
    alias: 'hydrogen',
    source: 'env'
  });
  assert.deepEqual(resolveModelSelection({ thinkingLevel: 'HIGH' }), { alias: 'neon', source: 'thinking' });
  assert.deepEqual(resolveModelSelection({ thinkingLevel: 'LOW' }), { alias: 'hydrogen', source: 'thinking' });
  assert.deepEqual(resolveModelSelection({}), { alias: 'neon', source: 'default' });
  assert.equal(resolveModelSelection({ requested: 'lv24-carbon' }).error, 'carbon-locked');
  const unknown = resolveModelSelection({ requested: 'lv24-mystery' });
  assert.equal(unknown.error, 'unknown-model');
  assert.deepEqual(unknown.choices, ['lv24-auto', 'lv24-hydrogen', 'lv24-neon', 'lv24-flash']);
});

test('legacy Gemini model names map instead of failing', () => {
  assert.deepEqual(resolveModelSelection({ requested: 'gemini-2.5-pro' }), { alias: 'neon', source: 'legacy' });
  assert.deepEqual(resolveModelSelection({ requested: 'gemini-3-flash' }), { alias: 'hydrogen', source: 'legacy' });
  assert.deepEqual(resolveModelSelection({ requested: 'gemini-2.5-flash-lite' }), { alias: 'flash', source: 'legacy' });
  assert.deepEqual(resolveModelSelection({ requested: 'auto' }), { alias: 'auto', source: 'legacy' });
  const locked = resolveModelSelection({ requested: 'gemini-3-ultra' });
  assert.equal(locked.error, 'carbon-locked');
  const unknown = resolveModelSelection({ requested: 'gemini-9-experimental' });
  assert.equal(unknown.alias, 'neon');
  assert.equal(unknown.source, 'legacy-fallback');
  assert.ok(unknown.warning.includes('gemini-9-experimental'));
  const unknownWithEnv = resolveModelSelection({ requested: 'gemini-9-experimental', envModel: 'hydrogen' });
  assert.deepEqual(unknownWithEnv, {
    alias: 'hydrogen',
    source: 'legacy-fallback',
    warning: 'unknown legacy model "gemini-9-experimental"; using "hydrogen"'
  });
  assert.equal(modelSelectionOrThrow(resolveModelSelection({ requested: 'gemini-2.5-pro' })).alias, 'neon');
});

test('chat store evicts the least recently used key at the cap', () => {
  const store = new Map();
  chatStoreSet(store, 'a', { url: 'u-a' }, 2);
  chatStoreSet(store, 'b', { url: 'u-b' }, 2);
  chatStoreGet(store, 'a');
  chatStoreSet(store, 'c', { url: 'u-c' }, 2);
  assert.deepEqual([...store.keys()], ['a', 'c']);
  chatStoreSet(store, 'd', { url: 'u-d' }, 2);
  assert.equal(store.size, 2);
  assert.equal(chatStoreGet(store, 'b'), null);
  assert.equal(CHAT_STORE_LIMIT, 50);
});

test('readiness expressions probe navigation and history', () => {
  const navigation = navigationProbeExpression();
  assert.ok(navigation.includes("document.readyState === 'complete'"));
  assert.ok(navigation.includes('location.pathname'));

  const text = 'Use list_directory with dir_path C:/x "quoted" \\ path';
  const history = historyProbeExpression(text);
  assert.ok(history.includes("document.querySelectorAll('user-query').length"));
  assert.ok(history.includes('document.title'));
  assert.ok(history.includes('innerText'));
  assert.ok(history.includes(JSON.stringify(text)));
});

test('firstUserTextFromRecords returns the original prompt, not a synthetic injection', () => {
  const records = [
    { role: 'user', kind: 'text', text: 'original task' },
    { role: 'model', kind: 'text', text: 'answer' },
    { role: 'user', kind: 'result', name: 'read_file', payload: '{}' },
    { role: 'user', kind: 'text', text: 'synthetic agent-result injection' }
  ];
  assert.equal(firstUserTextFromRecords(records), 'original task');
  assert.equal(firstUserTextFromRecords([records[1]]), '');
});

test('navigation wait requires complete load and the stored chat path', async () => {
  const run = async (value) =>
    waitForNavigation({ call: async () => ({ result: { value } }) }, '/app/abcdef', { timeoutMs: 50, pollMs: 1 });
  const complete = await run({ ready: true, path: '/app/abcdef' });
  assert.equal(complete.ready, true);
  assert.equal(complete.path, '/app/abcdef');
  const redirected = await run({ ready: true, path: '/app' });
  assert.equal(redirected.ready, false);
  assert.equal(redirected.reason, 'redirected');
  assert.equal(redirected.path, '/app');
  const otherChat = await run({ ready: true, path: '/app/ffffffff' });
  assert.equal(otherChat.reason, 'redirected');
  const timeout = await run({ ready: false, path: '' });
  assert.equal(timeout.reason, 'navigation-timeout');
});

test('history wait follows stored userQueries metadata, not transcript text', async () => {
  const records = [
    { role: 'user', kind: 'text', text: 'original task' },
    { role: 'user', kind: 'text', text: 'synthetic agent-result injection' }
  ];
  const first = firstUserTextFromRecords(records);
  assert.equal(first, 'original task');
  let probes = 0;
  let rendered = 1;
  const cdp = {
    call: async (method, params) => {
      probes += 1;
      assert.ok(params.expression.includes(JSON.stringify(first)));
      assert.ok(!params.expression.includes('synthetic agent-result injection'));
      return { result: { value: { count: rendered, title: 'Gemini', hasFirstUserText: false } } };
    }
  };
  const partial = await waitForHistoryRender(cdp, {
    timeoutMs: 0,
    pollMs: 1,
    firstUserText: first,
    minUserQueries: 2
  });
  assert.equal(partial.ready, false);
  assert.equal(partial.count, 1);
  assert.equal(partial.expected, 2);
  assert.equal(probes, 1);

  rendered = 2;
  const ready = await waitForHistoryRender(cdp, {
    timeoutMs: 100,
    pollMs: 1,
    firstUserText: first,
    minUserQueries: 2
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.count, 2);
  assert.equal(ready.expected, 2);

  const fallbackCdp = {
    call: async () => ({ result: { value: { count: 0, title: 'Gemini', hasFirstUserText: true } } })
  };
  const multiFallback = await waitForHistoryRender(fallbackCdp, {
    timeoutMs: 0,
    pollMs: 1,
    firstUserText: first,
    minUserQueries: 2
  });
  assert.equal(multiFallback.ready, false);
  const singleFallback = await waitForHistoryRender(fallbackCdp, {
    timeoutMs: 50,
    pollMs: 1,
    firstUserText: first,
    minUserQueries: 1
  });
  assert.equal(singleFallback.ready, true);
  assert.equal(singleFallback.count, 0);

  const emptyCdp = {
    call: async () => ({ result: { value: { count: 0, title: '', hasFirstUserText: false } } })
  };
  const failed = await waitForHistoryRender(emptyCdp, { timeoutMs: 0, pollMs: 1 });
  assert.equal(failed.ready, false);
  assert.equal(failed.reason, 'history-not-ready');
  assert.equal(failed.expected, 1);
  assert.equal(failed.count, 0);
});

test('readUserQueryCount returns null when the DOM is unreadable', async () => {
  assert.equal(await readUserQueryCount({ call: async () => ({ result: { value: 3 } }) }), 3);
  assert.equal(await readUserQueryCount({ call: async () => ({ result: { value: 0 } }) }), 0);
  assert.equal(await readUserQueryCount({ call: async () => ({ result: { value: -1 } }) }), null);
  assert.equal(await readUserQueryCount({ call: async () => ({ result: { value: 'nope' } }) }), null);
  assert.equal(
    await readUserQueryCount({
      call: async () => {
        throw new Error('context destroyed');
      }
    }),
    null
  );
  assert.equal(await readUserQueryCount(null), null);
});

test('a null user-query read never lowers the stored expectation', () => {
  assert.equal(mergeUserQueries(2, null), 2);
  assert.equal(mergeUserQueries(2, undefined), 2);
  assert.equal(mergeUserQueries(2, 0), 2);
  assert.equal(mergeUserQueries(2, 3), 3);
  assert.equal(mergeUserQueries(1, null), 1);
});

test('a retargeted continue URL clears the entry and forces a new chat', () => {
  const store = new Map();
  const stored = {
    url: 'https://gemini.google.com/app/aaaaaaaa',
    records: [{ role: 'user', kind: 'text', text: 'original' }],
    userQueries: 2
  };
  chatStoreSet(store, 'k', stored);
  const update = updateChatEntry(store, 'k', {
    mode: 'continue',
    stored,
    captured: 'https://gemini.google.com/app/bbbbbbbb',
    records: [...stored.records, { role: 'user', kind: 'text', text: 'orphan' }],
    countAfter: 3
  });
  assert.equal(update.stored, false);
  assert.equal(update.url, null);
  assert.ok(update.warning.includes('bbbbbbbb'));
  assert.equal(chatStoreGet(store, 'k'), null);

  chatStoreSet(store, 'k2', stored);
  const kept = updateChatEntry(store, 'k2', {
    mode: 'continue',
    stored,
    captured: stored.url,
    records: stored.records,
    countAfter: null
  });
  assert.equal(kept.stored, true);
  assert.equal(kept.url, stored.url);
  assert.equal(kept.userQueries, 2);

  const fresh = updateChatEntry(store, 'k3', {
    mode: 'new',
    captured: 'https://gemini.google.com/app/cccccccc',
    records: [],
    countAfter: null
  });
  assert.equal(fresh.userQueries, 1);
});

test('resolveContinueUrl keeps the stored chat when the app retargets', () => {
  const stored = 'https://gemini.google.com/app/aaaaaaaa';
  assert.deepEqual(resolveContinueUrl(stored, null), { url: stored, warning: null });
  assert.deepEqual(resolveContinueUrl(stored, stored), { url: stored, warning: null });
  const changed = resolveContinueUrl(stored, 'https://gemini.google.com/app/bbbbbbbb');
  assert.equal(changed.url, stored);
  assert.ok(changed.warning.includes('bbbbbbbb'));
  assert.ok(changed.warning.includes('aaaaaaaa'));
});

test('conversation keys separate sessions and agents but survive extensions', () => {
  const main = (contents) => ({
    systemInstruction: { parts: [{ text: 'You are Gemini CLI, the main agent.' }] },
    contents
  });
  const turn1 = [{ role: 'user', parts: [{ text: 'first prompt' }] }];
  const turn2 = [
    ...turn1,
    { role: 'model', parts: [{ text: 'answer' }] },
    { role: 'user', parts: [{ text: 'next prompt' }] }
  ];
  const key1 = conversationKey(main(turn1), 's1');
  const key1Extended = conversationKey(main(turn2), 's1');
  assert.equal(key1, 's1|main');
  assert.equal(key1Extended, key1);
  assert.notEqual(conversationKey(main(turn1), 's2'), key1);
  const subagent = conversationKey(
    {
      systemInstruction: { parts: [{ text: 'You are a codebase investigator.' }] },
      contents: turn1
    },
    's1'
  );
  assert.notEqual(subagent, key1);
  assert.match(subagent, /^s1\|[0-9a-f]{40}:[0-9a-f]{40}$/);
});

test('openChat retries navigation once when history is still empty', async () => {
  let navigations = 0;
  let historyPolls = 0;
  const cdp = {
    call: async (method, params) => {
      if (method === 'Page.navigate') {
        navigations += 1;
        return {};
      }
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression.includes('readyState')) {
        return { result: { value: { ready: true, path: '/app/abcdef' } } };
      }
      historyPolls += 1;
      const count = navigations >= 2 && historyPolls >= 2 ? 1 : 0;
      return { result: { value: { count, title: '', hasFirstUserText: false } } };
    }
  };
  const outcome = await openChat({ cdp }, 'https://gemini.google.com/app/abcdef', {
    timeoutMs: 200,
    pollMs: 1,
    retryAfterMs: 5,
    navigationTimeoutMs: 50
  });
  assert.equal(outcome.opened, true);
  assert.equal(outcome.count, 1);
  assert.equal(navigations, 2);
});

test('openChat fails fast when the app redirects away from the chat', async () => {
  let historyPolls = 0;
  const cdp = {
    call: async (method, params) => {
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression.includes('readyState')) {
        return { result: { value: { ready: true, path: '/app' } } };
      }
      historyPolls += 1;
      return { result: { value: { count: 1, title: 'Gemini', hasFirstUserText: true } } };
    }
  };
  const outcome = await openChat({ cdp }, 'https://gemini.google.com/app/abcdef', {
    timeoutMs: 50,
    pollMs: 1,
    navigationTimeoutMs: 50
  });
  assert.equal(outcome.opened, false);
  assert.equal(outcome.reason, 'redirected');
  assert.equal(outcome.path, '/app');
  assert.equal(historyPolls, 0);
});

test('GET /v1beta/models exposes servedModel and the lv24 catalogue', async () => {
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const expectedModel = process.env.LV24_GATEWAY_MODEL || 'neon';
  try {
    const payload = await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/v1beta/models`, (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            text += chunk;
          });
          response.on('end', () => resolve(JSON.parse(text)));
        })
        .on('error', reject);
    });
    assert.equal(payload.servedModel, expectedModel);
    assert.deepEqual(
      payload.models.map((model) => model.name),
      ['models/lv24-auto', 'models/lv24-hydrogen', 'models/lv24-neon', 'models/lv24-flash']
    );
    for (const model of payload.models) {
      assert.equal(model.displayName, 'LV24 Gemini Web');
      assert.deepEqual(model.supportedGenerationMethods, [
        'generateContent',
        'streamGenerateContent',
        'countTokens'
      ]);
    }
    assert.equal(modelsPayload().servedModel, expectedModel);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST with a locked or unknown model returns 400 before touching the browser', async () => {
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const post = (model) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }]
      });
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: `/v1beta/models/${model}:generateContent`,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            text += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode, payload: JSON.parse(text) }));
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  try {
    const carbon = await post('lv24-carbon');
    assert.equal(carbon.status, 400);
    assert.equal(carbon.payload.error.code, 400);
    assert.equal(carbon.payload.error.status, 'INVALID_ARGUMENT');
    assert.ok(carbon.payload.error.message.includes('lv24-neon'));
    assert.deepEqual(carbon.payload.error.choices, ['lv24-auto', 'lv24-hydrogen', 'lv24-neon', 'lv24-flash']);
    const unknown = await post('lv24-mystery');
    assert.equal(unknown.status, 400);
    assert.ok(unknown.payload.error.message.startsWith('Unknown model "lv24-mystery"'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('model resolver respects lv24-* selection and keeps chat continuation on prefix extension', () => {
  const sel = resolveModelSelection({ requested: 'lv24-neon', thinkingLevel: 'LOW', envModel: 'lv24-hydrogen' });
  assert.deepEqual(sel, { alias: 'neon', source: 'request' });
  const prev = [{ role: 'user', kind: 'text', text: 'read foo.txt' }];
  const next = [
    { role: 'user', kind: 'text', text: 'read foo.txt' },
    { role: 'model', kind: 'call', name: 'read_file', id: 'c1', payload: '{"path":"foo.txt"}' },
    { role: 'user', kind: 'result', name: 'read_file', id: 'c1', payload: '{"content":"ok"}' }
  ];
  assert.equal(isPrefixExtension(prev, next), true);
  assert.match(buildDeltaPrompt(next.slice(1)), /read_file/);
});

test('classifier calls are answered locally before model resolution', async () => {
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const post = (model) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'classify this' }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } }
        }
      });
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: `/v1beta/models/${model}:generateContent`,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            text += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode, payload: JSON.parse(text) }));
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  try {
    for (const model of ['lv24-mystery', 'gemini-2.5-pro']) {
      const response = await post(model);
      assert.equal(response.status, 200, model);
      const text = response.payload.candidates[0].content.parts[0].text;
      assert.deepEqual(JSON.parse(text), { answer: '' });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
