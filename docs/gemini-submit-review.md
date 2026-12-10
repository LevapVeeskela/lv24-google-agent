# Gemini submit failure on the default 9666 profile — independent review

> **Status (final):** the failure is fixed in the current change. Root cause
> confirmed: the launched path reused a hidden restored `about:blank` target and
> never activated it. The fix always creates a fresh target, activates it via
> `Page.bringToFront` + browser `Target.activateTarget`, checks
> visibility/focus, and submits with a trusted CDP mouse click (Enter uses
> `text:"\r"`). 50/50 Gemini tests, 248/248 total; live default-profile ask
> answered "работает". The review below remains the pre-fix analysis.

**Review target:** commit `69c6539` (`src/gemini.mjs`, `src/cli.mjs`, `test/gemini.test.mjs`).
This is an independent read-only review of the **pre-fix** behavior. The working tree currently has
an uncommitted 4-line `Page.bringToFront` addition in `src/gemini.mjs`; it is noted at the end but
is **not** assumed to be the fix and is not used as evidence below. Line numbers are from
`69c6539`; the current file shifts by +4 lines after `~2293`.

No live Gemini prompt was sent during this review; no cookies were read or modified. The
diagnostics below are from the existing `tmp/gemini-research/` captures and a read-only CDP
inspection of the already-open local browser.

---

## 1. Reproduction summary and exact error

Observed by the parent:

```text
# default profile / copied profile / port 9666
node src/cli.mjs gemini ask --model neon "<prompt>"
  -> GeminiDomError
     code: "submit"
     message: "The prompt stayed in the composer: Gemini did not create a user query after Enter or a Send click. ..."
     details: { queries: 0, sendClicked: true }

# research/reuse profile / port 9555
node src/cli.mjs gemini ask --model neon "<prompt>"
  -> answer "работает"
```

The exact throw site is `src/gemini.mjs:2815-2819`:

```js
throw new GeminiDomError(
  'submit',
  'The prompt stayed in the composer: Gemini did not create a user query after Enter or a Send click. ...',
  { queries: last?.count ?? 0, sendClicked: Boolean(send?.clicked) }
);
```

`queries` is `last?.count ?? 0`, so it cannot distinguish "no user-query nodes" from "the selector
found nothing / the read failed". `sendClicked: true` only means a candidate matched the broad
send-button selector and `el.click()` was invoked; it does **not** mean Gemini accepted the click.

`gemini models --port 9666` works. That path only opens/clicks the model menu
(`src/gemini.mjs:2350-2362`, `1784-1834`); it does not type a prompt, focus the composer, dispatch
Enter, or click Send. It is not evidence that the ask path is ready.

### Existing diagnostics

`tmp/gemini-research/debug-9666.json` (fresh debug tab, not the failed ask itself):

- URL `https://gemini.google.com/app?hl=ru`, title `Google Gemini`.
- Signed-in account/Pro state, model button already reports **Neon**
  (`debug-9666.json:331-340`).
- Composer is a Quill editor:
  `div.ql-editor.ql-blank... role="textbox" aria-label="Введите запрос для Gemini"`
  at `x=502,y=421,w=436,h=24` (`debug-9666.json:5-11`).
- `dialogs: []`; the element at the composer point is the editor paragraph, not a modal
  (`debug-9666.json:12-16`).
- No send button exists while the composer is empty. The buttons list contains model/voice/upload
  controls but no `send`/`Отправить` (`debug-9666.json:17-390`).
- `debug-9666.png` confirms a normal signed-in Gemini home with Neon selected; no page-level dialog.
- `tmp/gemini-research/send1/state.json:63-70` shows the working anonymous state after typing:
  the send button is `button[aria-label="Отправить сообщение"]` (no `data-test-id` in that capture).

Read-only `/json/list` on the already-open 9666 browser at review time showed:

```text
8 page targets:
  4 x https://gemini.google.com/app?hl=ru   (one visible, several hidden)
  1 x about:blank                          (hidden)
  2 x chrome://glic/                        (Gemini in Chrome)
  1 x chrome://settings/people
+ 2 browser_ui "Omnibox Popup" targets
```

This snapshot was taken after the debug tab was opened, so it is not proof of the exact failed
state; it does show that the copied profile restores many tabs and that an `about:blank` target can
be hidden/background. The existing `/json/list` ordering is not an activation signal.

---

## 2. Hypotheses, ranked

### H1 — High likelihood: the launched-browser path reuses a background/restored `about:blank` tab, and nothing activates it

**Why this is the leading hypothesis:** it is the only launch-path difference that matches all
three observations: 9666 fresh launch fails, 9555 reuse works, and `gemini models` (DOM-only) works.

Evidence:

- `findBlankTarget(port)` selects the first `about:blank`/`chrome://newtab` target from
  `/json/list` (`src/gemini.mjs:2124-2131`). It does not check `visibilityState`, active tab, window,
  or whether this is a restored tab.
- `openGemini` uses `findBlankTarget` **only when it launched Chrome** (`browserStarted`):
  `src/gemini.mjs:2250-2256`. If the endpoint already existed (`gemini models`/9555 reuse),
  `browserStarted` is false and it instead calls `createTarget(port, 'about:blank')`
  (`src/gemini.mjs:2259-2264`). A newly created `PUT /json/new` tab is normally the foreground tab;
  a restored `about:blank` target may be hidden behind the restored Gemini/settings tabs.
- The baseline has **no** `Page.bringToFront` or `Target.activateTarget` anywhere in
  `src/gemini.mjs` (grep: zero occurrences). `Page.navigate` is called at
  `src/gemini.mjs:2291` and the code immediately waits for chat state (`2295`) without activating
  the target.
- `Page.navigate` works in a hidden tab, and DOM checks can still pass. `waitForChatPage` only
  requires `hasChat = hasModelButton && hasTextbox` (`src/gemini.mjs:754-785`, `1720-1732`).
  A hidden/background target can therefore be declared "ready".
- `focusComposerExpression` calls only `el.focus()` on the DOM element
  (`src/gemini.mjs:1061-1079`); it does not activate the tab/window or check
  `document.hasFocus()`/`document.visibilityState`.
- `pressKey` dispatches CDP `Input.dispatchKeyEvent` to the target
  (`src/gemini.mjs:1702-1713`), but there is no guarantee the target's tab/window is foreground.
  The working 9555 path creates a new tab; the failing 9666 path can reuse a restored background
  tab.
- Read-only inspection showed the `about:blank` target as `visibility: hidden` while a restored
  Gemini tab was `visible`; all page targets reported `hasFocus: false` in that snapshot (the
  browser window itself was background, so this is supporting, not conclusive, evidence).
- `gemini models` succeeds because it only needs DOM `.click()`/evaluation; it does not exercise
  keyboard focus or submit behavior.

**Prediction if H1 is true:** calling `Page.bringToFront`/`Target.activateTarget` on the chosen
target before typing (or always creating a fresh foreground tab for a launched browser) makes the
same 9666 command work; the 9555 reuse path remains unchanged.

**Fix direction:** activate the target before navigation/interaction, not merely after it.
For `browserStarted`, either create a new tab with `createTarget` instead of reusing the restored
blank, or call `Target.activateTarget` via the browser WebSocket and `Page.bringToFront` on the
page session. Re-check `document.visibilityState === 'visible'` and `document.hasFocus()` before
`typePrompt`; retry activation once, then fail with a specific `target-background` error instead of
the generic `submit` error.

### H2 — Medium-high: `sendClicked: true` may be a wrong or untrusted synthetic click

Even if the target is foreground, the Send fallback is weak:

- `clickSendButtonExpression` uses `el.click()` (`src/gemini.mjs:1092-1116`) and a broad selector
  list:
  `button[data-test-id="send-button"]`, `button[data-test-id*="send"]`, `[data-test-id="send-button"]`,
  `button[aria-label*="Отправить"]`, `button[aria-label*="Send"]`, `button.send-button`
  (`1095-1102`). A substring match for `Отправить` can match "Отправить отзыв" or another feedback
  control, not necessarily "Отправить сообщение".
- The function returns only `{ clicked: true, selector }`; the eventual error drops the selector
  (`2818`), so the parent cannot tell which element was clicked.
- The same module already knows synthetic clicks can be ignored by this Angular UI:
  `selectModel` retries with a real mouse click because "some Angular rows ignore synthetic clicks"
  (`src/gemini.mjs:2427-2431`), using `mouseClickMenuItem`
  (`src/gemini.mjs:1932-1939`, `Input.dispatchMouseEvent`). The send button lives in the same
  Angular app and may have the same behavior.
- `sendClicked: true` is therefore not evidence of submission; it only proves one DOM click was
  dispatched. A visually disabled button that lacks `disabled`/`aria-disabled` on the element the
  selector matched would also satisfy the current filter.

**Fix direction:** return the full candidate set (selector, aria, test-id, rect, disabled,
`elementFromPoint` hit); prefer exact `data-test-id="send-button"` / exact
`aria-label="Отправить сообщение"` / `"Send message"` over `*="Отправить"`; after
`scrollIntoView`, click the rect center with trusted `Input.dispatchMouseEvent`
(`mouseMoved` → `mousePressed` → `mouseReleased`), verify the hit target, and only then fall back to
`el.click()`. Keep `sendClicked` but add `sendSelector`, `sendRect`, `sendDisabled`, and
`sendCandidates` to the error details.

### H3 — Medium-low: the Enter key event/focus is insufficient on this page

`pressKey(cdp, 'Enter')` sends only `keyDown`/`keyUp` with `key`, `code`, and virtual key codes
(`src/gemini.mjs:1702-1713`). It does not include `text`/`unmodifiedText`, and there is no
`Page.bringToFront`/focus check before it. A normal Chrome Enter key event carries
`text: "\r"`; a Quill/Angular editor or a page that uses `beforeinput` can treat the current event
as a newline or ignore it.

This is not sufficient on its own because the 9555 profile works with the same payload, but it
explains why the code immediately falls through to the Send click on 9666. If the copied profile
has Enter-to-send disabled (or the page's focus is in browser UI), Enter will always insert a
newline and the only submit path becomes H2.

**Fix direction:** send a complete Enter sequence (`keyDown` with `text: "\r"` and
`unmodifiedText: "\r"`, then `keyUp`; consider `type: "rawKeyDown"` + `char` depending on Chrome),
and only then fall back to Send. Add a test that asserts the payload includes `text`.

### H4 — Low-medium: the Quill editor accepts DOM text but its internal state/send button stays disabled

`typePrompt` verifies only `composer.innerText`/`textContent` contains the prompt
(`src/gemini.mjs:2744-2776`). It does not check `ql-editor.ql-blank`, the editor's internal model,
or whether the send button became enabled. In the debug snapshot the composer is
`ql-editor ql-blank` (empty). If `Input.insertText` updates the DOM but not Quill's text-change
state, the text is visible while the app considers the editor empty; Send would be disabled or a
no-op.

The working 9555 path makes this less likely as the primary cause, but it is a plausible
profile/UI-version difference. A robust check after typing is: composer text present, `ql-blank`
removed, and a visible enabled send candidate exists before attempting Enter.

### H5 — Low: Chrome sign-in/sync/restore UI or an omnibox popup steals focus

The copied profile is signed in and restores many tabs; Chrome may show a "Restore pages?"/
sign-in/sync bubble or keep an omnibox popup open. The `/json/list` snapshot contained two
`browser_ui` "Omnibox Popup" targets, which is browser UI, not page DOM. `debug-9666.json` shows
no page-level dialog and the page overlay at the composer point is just the editor paragraph, so
this is not a page modal; it could still steal keyboard focus from the page and make Enter go to
browser UI.

`Page.bringToFront`/`Target.activateTarget` should focus the tab; if browser chrome still owns
focus, the failure should report `visibility`/`hasFocus` rather than masquerade as `submit`.

### H6 — Very low: viewport or model-menu state

The debug screenshot/viewport (1265×867) has the composer at x=502..938 and the model button at
x=956..1052; the send button would be at the right edge, still within the window. The model button
reports "currently used Neon" (`debug-9666.json:331-340`), so the model selection is not pending.
`selectModel` verifies the checked row (`src/gemini.mjs:2417-2453`) and `closeModelMenu` waits for
the menu to close (`1836-1852`). These are worth re-checking in the fixed flow, but the evidence
does not support them as the primary cause.

---

## 3. Recommended fix (no code edits here)

### A. Target activation (H1) — first

1. In `openGemini`, after connecting to `pageCdp` and before `Page.navigate`, call
   `await pageCdp.call('Page.bringToFront')`.
2. For `browserStarted`, call `Target.activateTarget` with `target.id` on the browser WebSocket
   (the `version.webSocketDebuggerUrl` from `/json/version`) or simply always create a fresh tab
   with `createTarget`; do not trust the first `/json/list` `about:blank` target as the active one.
3. Re-activate immediately before `typePrompt` and before `submitPrompt` (or once at the start of
   `askGemini`) to recover if a restored tab/window took focus.
4. After activation, evaluate and attach to diagnostics:

```js
{
  visibility: document.visibilityState,
  hasFocus: document.hasFocus(),
  activeElement: { tag, aria },
  targetId,
  targetUrl
}
```

If not `visible`, retry activation once; if still not, throw a typed `target-background` error with
the state, not a generic `submit` error.

### B. Submit (H2/H3)

1. Build a send-button snapshot with exact candidates first:
   `button[data-test-id="send-button"]`, exact aria "Отправить сообщение"/"Send message", then
   broader matches. Include `rect`, `disabled`, `aria-disabled`, `getClientRects().length`, and
   `document.elementFromPoint(center) === el || el.contains(hit)`.
2. Click with trusted CDP mouse events at the rect center after `scrollIntoView`; fall back to
   `el.click()` only if the mouse click cannot be delivered. Return `selector`, `rect`,
   `candidates`, and whether the hit test passed.
3. Dispatch Enter with `text: "\r"`/`unmodifiedText: "\r"` (and test in Chrome 158), then keyUp.
4. After each attempt, verify both independent signals: composer cleared (current check) and
   user-query count increased. Do not rely on `sendClicked` alone.
5. Improve the error payload:
   `{ queries: last?.count ?? null, baselineQueries, sendClicked, sendSelector, sendRect,
      sendDisabled, candidates, composerLength, composerClass, activeElement, visibility,
      hasFocus, targetId, targetUrl, enterDispatched }`.
   Do not include the prompt or cookies; lengths/flags are enough.

### C. Diagnostics

`runGeminiAsk` opens with `keepOpen: false` (`src/cli.mjs:881`), and `openGemini` closes a browser
it started on error (`src/gemini.mjs:2332-2338`). That destroys the failed tab before inspection.
Add a debug path (for example `gemini ask --debug`, or save a sanitized snapshot when `submit`
fails) that records the target ID, visibility/focus, active element, composer class/text length,
send candidates, and button rects. Do not save prompts, cookie values, or account data.

### D. Tests

Current `test/gemini.test.mjs` has 43 passing tests and `test/gemini-cli.test.mjs` has 20, but none
exercise the submit path. Add:

1. **Pure expression tests** for the send-button snapshot:
   - empty composer → no candidates;
   - the correct `aria="Отправить сообщение"` button is selected;
   - a `aria="Отправить отзыв"`/feedback button is not selected;
   - disabled/`aria-disabled="true"`/hidden buttons are excluded;
   - `data-test-id="send-button"` wins over broad matches.
2. **Fake-CDP `submitPrompt` test** (export or extract a testable helper):
   - Enter does not clear → send snapshot → trusted mouse events → composer clears → success;
   - Enter does not clear → click accepted but composer stays → error contains selector/rect and
     `queries: null` vs `0` distinction.
3. **`pressKey` test** with a fake CDP: assert Enter keyDown includes `text: "\r"` and keyUp is sent.
4. **Target-selection test** for `openGemini`: mock `/json/list` with a hidden `about:blank` and a
   visible Gemini tab; assert the chosen target is activated (or that a new tab is created) before
   any prompt interaction. Extracting `findBlankTarget`/`chooseTarget` or injecting
   `listPageTargets`/`createTarget` would make this testable without Chrome.
5. **Regression smoke** (manual, not CI): fresh Chrome on 9666 with the copied profile and multiple
   restored tabs; `gemini models` then `gemini ask --model neon`; repeat on 9555 reuse. No live
   Google calls in automated tests.

---

## 4. Residual unknowns and risks

Residual unknowns that decide between H1 and H2/H3:

- **Was the failing run a fresh launch or a reuse?** H1 applies only when `openGemini` launched
  Chrome (`browserStarted = true`). If the failing 9666 run reused an already-open browser
  (`browserStarted = false`), it went through `createTarget` like 9555, and H2/H3/editor-state
  become more likely. The current error details do not include `browserStarted`, target ID, or
  target URL. Capture those first.
- **Which send candidate was clicked?** The error drops `send.selector`; we cannot tell whether
  it was the exact "Отправить сообщение" button or a broad `*="Отправить"` match.
- **What were `visibilityState` and `document.hasFocus()` at submit time?** The read-only snapshot
  was taken after the debug tab opened, not during the failed ask.
- **Was a Chrome restore/sync/omnibox bubble open?** The `/json/list` snapshot showed `browser_ui`
  Omnibox Popup targets, but their state at failure is unknown.
- **Did the editor's internal Quill state update?** There is no post-typing snapshot showing
  whether `ql-blank` was removed and whether Send became enabled.
- **Was Enter-to-send enabled in the copied profile?** It may differ from the 9555 profile; no
  preference capture was saved.

Risks and edge cases:

- **Activation steals focus.** `Page.bringToFront`/`Target.activateTarget` moves the user's browser
  focus. For an explicit CLI browser action this is acceptable, but do not do it silently in a
  shared browser window; document it.
- **Multiple windows/tabs.** `/json/list` order is not an activation contract. Prefer
  `Target.activateTarget` on the specific target; `Page.bringToFront` may activate the tab but not
  raise the OS window. A restored `about:blank` may belong to a different window.
- **Chrome restore/sync UI.** The copied profile can show "Restore pages?" or a sync/sign-in bubble
  outside page DOM. Activation may not dismiss it; the user may need to close it once. Do not delete
  session files or profile data to "fix" this.
- **Trusted mouse coordinates.** Zoom, device scale, scroll, and overlays can move the hit point.
  `scrollIntoView`, compute the rect, and verify `elementFromPoint`; do not click an arbitrary
  center of the page.
- **Enter-to-send preference.** The account/profile may have Enter set to newline. The Send-button
  fallback must work without relying on Enter.
- **Quill internal state.** Visible text does not guarantee the app's editor model is updated.
  Check `ql-blank`, send-button enabled state, and the composer clear after submit.
- **Diagnostic ambiguity.** `queries: 0` currently conflates a null selector result with zero
  queries. Fix the reporting to `null` vs `0`; otherwise the next failure is ambiguous again.
- **The uncommitted 4-line `Page.bringToFront` patch** (current working tree, after `Page.navigate`
  and after `waitForChatPage`) is consistent with H1 but is unverified. It does not address H2
  (synthetic/wrong Send click), H3 (Enter payload), or the missing readiness/error diagnostics.
  Do not treat its presence as a completed fix.
- **`gemini models` success is not a readiness test.** It exercises only menu DOM; ask needs
  focus, keyboard/click input, and query detection.
- **No live Google calls in automated tests.** Use fixtures/fake CDP; manual smoke for the final
  verification, and never log prompts/cookies.

---

## 5. Verification checklist for the parent

1. Static: `node --check src/gemini.mjs` and `node --check src/cli.mjs`.
2. Static: grep confirms `Page.bringToFront` (and preferably `Target.activateTarget`) runs **before**
   `typePrompt`/`Page.navigate`; the send path uses a trusted mouse click or includes a fallback;
   Enter keyDown includes `text: "\r"`.
3. Unit: `node --test test/gemini.test.mjs` (43+ tests) and `node --test test/gemini-cli.test.mjs`
   (20+), plus the new submit/target tests.
4. 9666 fresh launch with the copied profile:
   - `node src/cli.mjs gemini models --json` — still works;
   - `node src/cli.mjs gemini ask --model neon "<prompt>"` — answer returned, composer cleared,
     no `code: "submit"`.
5. 9666 reuse path (browser already open): same ask succeeds.
6. 9555 reuse regression: same ask still returns the known answer.
7. Multiple restored tabs: verify the target is visible/active, and no unrelated user tab is closed
   or navigated.
8. Chrome restore/sign-in/sync bubble or omnibox popup open: ask either works after activation or
   fails with a specific visibility/focus error and a safe recovery hint.
9. Enter-to-send disabled or editor does not clear: trusted Send click still submits and the query
   count increments.
10. Error path: simulate no send button / hidden target; error contains target ID, visibility,
    focus, composer length/class, send candidates/selector/rect, and distinguishes `queries: null`
    from `0`; no prompt or cookie values appear.
11. Final: only the intended fix files are modified; `docs/gemini-submit-review.md` remains the
    only review-owned file; no live Google calls were added to CI.
