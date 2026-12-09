import readline from 'node:readline/promises';

/**
 * Chat REPL for Google AI Mode.
 *
 * Stateful mode (openSession + followUp): the server keeps the conversation;
 * the local transcript is for display and for the stateless fallback.
 * Stateless mode (askFn only): every turn rebuilds one prompt from a system
 * instruction, the last turns and the new message. Chat never executes tools.
 */

export const DEFAULT_MAX_PROMPT_CHARS = 7000;
export const DEFAULT_MAX_TURNS = 8;
export const MAX_CHAT_MESSAGE_CHARS = 4000;

export const CHAT_AUTH_HINT =
  'Run `node src/cli.mjs auth`, resolve any consent/CAPTCHA in the visible Chrome window, then retry.';

export const CHAT_SYSTEM_PROMPT = `Ты — ассистент в терминале. Отвечай кратко и по существу на языке вопроса.
Контекст ниже — предыдущие сообщения диалога; он нужен только для связности.
Не вызывай инструменты, не выводи JSON-команды и не проси доступ к файлам или сети.
Если данных не хватает, скажи об этом и задай один уточняющий вопрос.`;

const ROLE_LABELS = {
  user: 'ПОЛЬЗОВАТЕЛЬ',
  assistant: 'АССИСТЕНТ'
};

const CONTEXT_OPEN = '\n\nКОНТЕКСТ:\n';
const QUESTION_OPEN = '\n\nВОПРОС: ';
const EMPTY_CONTEXT = '(нет)';
const HELP_TEXT = [
  'Commands:',
  '  /new      start a new conversation: clears the server session and the local transcript',
  '  /context  show mode, turn and the local transcript summary',
  '  /json     toggle JSON output for answers and events',
  '  /help     show this help',
  '  /exit     quit (also /quit, Ctrl+C)'
].join('\n');

export function normalizeTurns(turns) {
  if (!Array.isArray(turns)) return [];
  return turns
    .filter(
      (turn) =>
        turn &&
        (turn.role === 'user' || turn.role === 'assistant') &&
        typeof turn.content === 'string' &&
        turn.content.trim().length > 0
    )
    .map((turn) => ({ role: turn.role, content: turn.content }));
}

export function formatTurn(turn) {
  const label = ROLE_LABELS[turn?.role] ?? ROLE_LABELS.user;
  return `${label}: ${turn?.content ?? ''}`;
}

/**
 * Keep the newest turns that fit into maxChars.
 * Oldest turns are dropped first; a single oversized newest turn is truncated.
 * Returned turns keep chronological order.
 */
export function trimContext(turns, maxChars = DEFAULT_MAX_PROMPT_CHARS) {
  const list = normalizeTurns(turns);
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : DEFAULT_MAX_PROMPT_CHARS;
  const kept = [];
  let used = 0;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const turn = list[i];
    const line = formatTurn(turn);
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost <= budget) {
      kept.unshift(turn);
      used += cost;
      continue;
    }
    if (kept.length === 0) {
      const label = `${ROLE_LABELS[turn.role]}: `;
      const room = budget - label.length;
      if (room > 0) kept.unshift({ role: turn.role, content: turn.content.slice(0, room) });
    }
    break;
  }

  return kept;
}

/**
 * Build the rendered context block for a stateless turn.
 * questionLength is reserved up-front so buildChatPrompt stays within maxChars.
 */
export function buildChatContext({
  turns = [],
  system = CHAT_SYSTEM_PROMPT,
  maxChars = DEFAULT_MAX_PROMPT_CHARS,
  maxTurns = DEFAULT_MAX_TURNS,
  questionLength = 0
} = {}) {
  const limit = Number.isFinite(maxTurns) ? Math.max(0, Math.floor(maxTurns)) : DEFAULT_MAX_TURNS;
  const recent = limit > 0 ? normalizeTurns(turns).slice(-limit) : [];
  const fixed =
    String(system).length +
    CONTEXT_OPEN.length +
    QUESTION_OPEN.length +
    EMPTY_CONTEXT.length +
    Math.max(0, Number(questionLength) || 0);
  const budget = Math.max(0, maxChars - fixed);
  const kept = trimContext(recent, budget);
  return {
    turns: kept,
    text: kept.length ? kept.map(formatTurn).join('\n') : EMPTY_CONTEXT
  };
}

/**
 * Build one stateless prompt: system instruction + last turns + new message.
 * The result is <= maxChars unless maxChars is smaller than the fixed part.
 */
export function buildChatPrompt({
  message,
  turns = [],
  system = CHAT_SYSTEM_PROMPT,
  maxChars = DEFAULT_MAX_PROMPT_CHARS,
  maxTurns = DEFAULT_MAX_TURNS
} = {}) {
  const question = typeof message === 'string' ? message.trim() : '';
  if (!question) throw new Error('Chat message is empty');

  const context = buildChatContext({ turns, system, maxChars, maxTurns, questionLength: question.length });
  return `${system}${CONTEXT_OPEN}${context.text}${QUESTION_OPEN}${question}`;
}

function stageOf(error) {
  return error?.details?.stage ?? error?.stage ?? null;
}

function isBotCheckError(error) {
  return stageOf(error) === 'bot-check' || error?.code === 'bot-check';
}

function isReadlineClosedError(error) {
  return error?.code === 'ERR_USE_AFTER_CLOSE' || /readline was closed/i.test(error?.message ?? '');
}

/**
 * Interactive REPL.
 *
 * options:
 * - askFn(prompt) -> { answer, elapsedMs? }: stateless transport and fallback.
 * - openSession(message) -> session-like { answer, turn, ... }: stateful start.
 * - followUp(session, message) -> { answer, session }: stateful next turn.
 *   When both are functions, stateful mode is active; otherwise stateless only.
 * - isSessionExpired(error) -> boolean: defaults to code/name detection.
 *
 * JSON mode emits one object per line on stdout. Answer events contain only
 * ok/mode/turn/answer/elapsedMs; token fields and session objects are never
 * serialized.
 */
export async function runChat(options = {}) {
  const {
    askFn,
    openSession,
    followUp,
    isSessionExpired = (error) => error?.code === 'session-expired' || error?.name === 'SessionExpiredError',
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    json = false,
    maxChars = DEFAULT_MAX_PROMPT_CHARS,
    maxTurns = DEFAULT_MAX_TURNS,
    onError = (error) => errorOutput.write(`ERROR: ${error.message}\n`)
  } = options;

  const statefulAvailable = typeof openSession === 'function' && typeof followUp === 'function';
  if (typeof askFn !== 'function' && !statefulAvailable) {
    throw new Error('runChat requires askFn, or both openSession and followUp');
  }

  let turns = [];
  let session = null;
  let statefulEnabled = statefulAvailable;
  let jsonMode = Boolean(json);
  let stopped = null;

  // Prompts/diagnostics go to errorOutput so stdout carries only answers/events.
  const rl = readline.createInterface({
    input,
    output: errorOutput,
    terminal: Boolean(input.isTTY)
  });

  // readline keeps reading while an answer is in flight. Queue the lines here
  // so a piped stdin that reaches EOF mid-request does not lose buffered lines.
  const pendingLines = [];
  let inputClosed = false;
  let interrupted = false;
  let wakeReader = null;

  const wakeReaderNow = () => {
    if (!wakeReader) return;
    const resolve = wakeReader;
    wakeReader = null;
    resolve();
  };

  rl.on('line', (line) => {
    pendingLines.push(String(line ?? ''));
    wakeReaderNow();
  });
  rl.on('close', () => {
    inputClosed = true;
    wakeReaderNow();
  });
  rl.on('SIGINT', () => {
    interrupted = true;
    inputClosed = true;
    rl.close();
    wakeReaderNow();
  });

  async function* readLines() {
    while (!interrupted) {
      if (pendingLines.length) {
        yield pendingLines.shift();
        continue;
      }
      if (inputClosed) return;
      await new Promise((resolve) => {
        wakeReader = resolve;
      });
    }
  }

  const promptIfOpen = () => {
    if (inputClosed || interrupted) return;
    try {
      rl.prompt();
    } catch (error) {
      if (error?.code !== 'ERR_USE_AFTER_CLOSE') throw error;
    }
  };

  const writeLine = (text) => output.write(`${text}\n`);
  const mode = () => (statefulEnabled ? 'stateful' : 'fallback');
  const nextTurn = () => Math.floor(turns.length / 2) + 1;

  const emit = (event, text) => {
    if (jsonMode) writeLine(JSON.stringify(event));
    else if (text) writeLine(text);
  };

  const emitAnswer = (answer, elapsedMs, eventMode, turn) => {
    emit({ ok: true, mode: eventMode, turn, answer, elapsedMs }, answer);
  };

  const emitWarning = (type, message, extra = {}) => {
    emit(
      { ok: true, event: type, mode: mode(), turn: nextTurn(), message, ...extra },
      `[warn] ${message}`
    );
  };

  const reportError = (error) => {
    const stage = stageOf(error);
    if (jsonMode) {
      writeLine(
        JSON.stringify({
          ok: false,
          event: 'error',
          mode: mode(),
          turn: nextTurn(),
          error: error.message,
          ...(stage ? { stage } : {})
        })
      );
    }
    onError(error);
  };

  const stopForBotCheck = (error) => {
    session = null;
    stopped = 'bot-check';
    if (jsonMode) {
      writeLine(
        JSON.stringify({
          ok: false,
          event: 'stopped',
          mode: mode(),
          turn: nextTurn(),
          error: error.message,
          stage: 'bot-check',
          hint: CHAT_AUTH_HINT
        })
      );
    }
    onError(error);
    errorOutput.write(`Hint: ${CHAT_AUTH_HINT}\n`);
  };

  const recordExchange = (question, answer) => {
    turns = [
      ...turns,
      { role: 'user', content: question },
      { role: 'assistant', content: answer }
    ].slice(-Math.max(2, maxTurns));
  };

  const answerStateless = async (message, turn = nextTurn()) => {
    if (typeof askFn !== 'function') throw new Error('Stateless fallback is not configured');
    const started = Date.now();
    const prompt = buildChatPrompt({ message, turns, maxChars, maxTurns });
    const result = await askFn(prompt);
    const answer = typeof result?.answer === 'string' ? result.answer : '';
    const elapsedMs = Number.isFinite(result?.elapsedMs) ? result.elapsedMs : Date.now() - started;
    recordExchange(message, answer);
    emitAnswer(answer, elapsedMs, 'fallback', turn);
  };

  const startStateful = async (message) => {
    const turn = nextTurn();
    const started = Date.now();
    try {
      const opened = await openSession(message);
      session = opened;
      const answer = typeof opened?.answer === 'string' ? opened.answer : '';
      recordExchange(message, answer);
      emitAnswer(answer, Date.now() - started, 'stateful', turn);
      return 'continue';
    } catch (error) {
      if (isBotCheckError(error)) {
        stopForBotCheck(error);
        return 'stop';
      }
      statefulEnabled = false;
      const stage = stageOf(error);
      emitWarning(
        'fallback',
        `Stateful chat is unavailable (${error.message}); using the stateless fallback.`,
        stage ? { stage } : {}
      );
      try {
        await answerStateless(message, turn);
      } catch (fallbackError) {
        if (isBotCheckError(fallbackError)) {
          stopForBotCheck(fallbackError);
          return 'stop';
        }
        reportError(fallbackError);
      }
      return 'continue';
    }
  };

  const recoverSession = async (message, turn = nextTurn()) => {
    session = null;
    const started = Date.now();
    try {
      const opened = await openSession(message);
      session = opened;
      emitWarning('session-reset', 'Conversation state expired; started a new session (context reset).');
      const answer = typeof opened?.answer === 'string' ? opened.answer : '';
      recordExchange(message, answer);
      emitAnswer(answer, Date.now() - started, 'stateful', turn);
      return 'continue';
    } catch (error) {
      if (isBotCheckError(error)) {
        stopForBotCheck(error);
        return 'stop';
      }
      statefulEnabled = false;
      const stage = stageOf(error);
      emitWarning(
        'fallback',
        `New session failed (${error.message}); using the stateless fallback with compacted history.`,
        stage ? { stage } : {}
      );
      try {
        await answerStateless(message, turn);
      } catch (fallbackError) {
        if (isBotCheckError(fallbackError)) {
          stopForBotCheck(fallbackError);
          return 'stop';
        }
        reportError(fallbackError);
      }
      return 'continue';
    }
  };

  const followStateful = async (message) => {
    const turn = nextTurn();
    const started = Date.now();
    try {
      const result = await followUp(session, message);
      session = result?.session ?? session;
      const answer = typeof result?.answer === 'string' ? result.answer : '';
      recordExchange(message, answer);
      emitAnswer(answer, Date.now() - started, 'stateful', turn);
      return 'continue';
    } catch (error) {
      if (isBotCheckError(error)) {
        stopForBotCheck(error);
        return 'stop';
      }
      if (isSessionExpired(error)) return recoverSession(message, turn);
      reportError(error);
      return 'continue';
    }
  };

  const handleUserMessage = async (message) => {
    if (!statefulEnabled) {
      try {
        await answerStateless(message);
      } catch (error) {
        if (isBotCheckError(error)) {
          stopForBotCheck(error);
          return 'stop';
        }
        reportError(error);
      }
      return 'continue';
    }
    if (!session) return startStateful(message);
    return followStateful(message);
  };

  errorOutput.write(
    `chat: Google AI Mode (${statefulAvailable ? 'stateful with stateless fallback' : 'stateless'}), no local tools. /help for commands.\n`
  );

  let exitEmitted = false;
  const emitExit = () => {
    if (exitEmitted) return;
    exitEmitted = true;
    if (!jsonMode) return;
    writeLine(
      JSON.stringify({
        ok: !stopped,
        command: 'exit',
        mode: mode(),
        turns: turns.length,
        ...(stopped ? { stopped } : {})
      })
    );
  };

  try {
    rl.setPrompt('you> ');
    promptIfOpen();

    try {
      for await (const line of readLines()) {
        const text = String(line ?? '').trim();

        if (!text) {
          promptIfOpen();
          continue;
        }

        if (text.startsWith('/')) {
          const name = text.split(/\s+/, 1)[0].toLowerCase();

          if (name === '/exit' || name === '/quit') break;

          if (name === '/new') {
            turns = [];
            session = null;
            statefulEnabled = statefulAvailable;
            const message = statefulAvailable
              ? 'Новый диалог: серверная сессия и локальный транскрипт очищены.'
              : 'Контекст очищен.';
            emit({ ok: true, command: 'new', mode: mode(), turn: 0, message }, message);
          } else if (name === '/help') {
            emit(
              {
                ok: true,
                command: 'help',
                mode: mode(),
                turn: nextTurn(),
                commands: ['/new', '/context', '/json', '/help', '/exit'],
                stateful: statefulAvailable
              },
              HELP_TEXT
            );
          } else if (name === '/context') {
            const context = buildChatContext({ turns, maxChars, maxTurns });
            const modeName = mode();
            if (jsonMode) {
              writeLine(
                JSON.stringify({
                  ok: true,
                  command: 'context',
                  mode: modeName,
                  turn: nextTurn(),
                  turns: context.turns.length,
                  chars: context.text.length,
                  text: context.text,
                  statefulSession: Boolean(session)
                })
              );
            } else {
              const header =
                modeName === 'stateful'
                  ? `Режим: stateful${session ? ' (серверная сессия активна)' : ' (сессия ещё не открыта)'}; локальный транскрипт: ${context.turns.length} turn(s), ${context.text.length} chars`
                  : `Режим: fallback (stateless); локальный транскрипт: ${context.turns.length} turn(s), ${context.text.length} chars`;
              writeLine(`${header}\n${context.text}`);
            }
          } else if (name === '/json') {
            jsonMode = !jsonMode;
            if (jsonMode) writeLine(JSON.stringify({ ok: true, command: 'json', json: true, mode: mode(), turn: nextTurn() }));
            else writeLine('JSON mode: off');
          } else {
            emit(
              { ok: false, command: name, mode: mode(), turn: nextTurn(), error: 'Unknown command' },
              `Unknown command: ${name}\n${HELP_TEXT}`
            );
          }

          promptIfOpen();
          continue;
        }

        if (text.length > MAX_CHAT_MESSAGE_CHARS) {
          onError(new Error(`Message is too long (${text.length} > ${MAX_CHAT_MESSAGE_CHARS} chars).`));
          promptIfOpen();
          continue;
        }

        const outcome = await handleUserMessage(text);
        if (outcome === 'stop') break;
        promptIfOpen();
      }
    } catch (error) {
      if (!isReadlineClosedError(error)) throw error;
    }
  } finally {
    rl.close();
  }

  emitExit();

  return { turns: turns.length, mode: mode(), stopped, exitEmitted };
}
