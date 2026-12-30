# TriageForge

TriageForge is a multi-agent incident triage tool for small dev teams and students running services. You paste or upload logs (or load a bundled sample). A pipeline of five agents (router, log analyst, root cause, fix proposer, verifier) works over shared run memory. The orchestrator runs log tools between the agents, and the log analyst, root-cause and verifier agents can also call three log tools themselves through Gemini function calling (the model decides which tool to call and with what arguments; at most 6 calls per agent and a token limit per run). The output is a ranked diagnosis with evidence, a proposed fix and a verifier verdict for each hypothesis, plus a replayable trace of every step. Every agent's answer comes from Google Gemini (default model `gemini-3.8-flash`, second choice `gemini-3.5-flash-lite` when the first is rate limited), so **a Gemini API key is required**: set `TRIAGEFORGE_GEMINI_API_KEY` or `GEMINI_API_KEY` (free key at https://aistudio.google.com/apikey). Without a key, the server starts in **setup mode**: the page opens and says plainly that a key is needed and how to set it, and `POST /api/triage` answers HTTP `503`; nothing runs and no diagnosis is invented. The one exception is a visitor who types their own Gemini key into the page's optional key field: that one run uses their key, which is never saved or logged (see "Your own Gemini key" in section 1). Until then the Run controls are disabled. The CLI (`npm run triage`) and `npm run eval` refuse to run without a key and say which variable is missing. You can also add source files or a `.zip` of your project; the root-cause agent can then read them and cite the faulty file and line (section 1). The logs you run, and any source files you add, are sent to Google Gemini. Before anything is sent, TriageForge masks secrets, e-mail addresses and IP addresses in them (section 6); the masking is pattern-based and can miss things. On Gemini's free tier, Google may use the data you send to improve its products, so do not send logs you are not allowed to share. The page says the same in a notice next to the inputs.

> **To fill in before submitting:**
> Live app: https://triageforge.onrender.com
> Video: <add your walkthrough link>

## 1. Quick start

You need Node.js **24 or newer**: Node 24 runs the `.ts` files directly (type stripping), so `npm start` needs no build step. You also need a **Google Gemini API key**: get a free one at https://aistudio.google.com/apikey. The key is read from `TRIAGEFORGE_GEMINI_API_KEY` or `GEMINI_API_KEY`, sent only in the `x-goog-api-key` header and never logged or printed.

### Windows (PowerShell)

```powershell
node --version                      # must print v24.x or newer
git clone https://github.com/25f3004292/triageforge.git triageforge
cd triageforge
npm install                         # dev tools only (typescript, @types/node)
$env:GEMINI_API_KEY = '<your key>'
npm start                           # TriageForge listening on http://0.0.0.0:3000 (live mode, Gemini model gemini-3.8-flash, second choice: gemini-3.5-flash-lite; daily limits: 10 per visitor, 100 in total)
npm run triage -- data/samples/db-pool-exhaustion/api.log data/samples/db-pool-exhaustion/db.log   # (second window, key set) prints the TriageResult JSON
```

Open **http://localhost:3000** in your browser. Do not use `0.0.0.0` as the address: that is only the interface the server binds to.

Leave `npm start` running. In a **second** PowerShell window, check that it is healthy:

```powershell
Invoke-RestMethod http://localhost:3000/health
# status: ok   mode: live   model: gemini-3.8-flash   limits: @{perVisitor=10; total=100}   uptimeSec: <seconds>
curl.exe http://localhost:3000/health
# {"status":"ok","mode":"live","model":"gemini-3.8-flash","limits":{"perVisitor":10,"total":100},"uptimeSec":3}
```

Stop the server with `Ctrl+C` in its window.

### Without a key: setup mode

If neither variable is set, `npm start` still starts, but in **setup mode**. It logs `TriageForge listening on http://0.0.0.0:3000 (setup mode: no TRIAGEFORGE_GEMINI_API_KEY / GEMINI_API_KEY set; daily limits: 10 per visitor, 100 in total; visitors can enter their own Gemini key on the page)` followed by the setup message (where to get a key, which variable to set, the bash and PowerShell commands, and that you must restart). Then:

- The page opens and shows a setup panel with the same text; the mode badge says `setup needed`. The Run controls stay disabled until a visitor types their own Gemini key into the optional key field (see "Your own Gemini key" below).
- `/health` and `/api` answer `{"status":"ok","mode":"setup","model":null,"userKey":true,"setup":"<setup message>",...}`.
- The UI files, `GET /api/samples` and `GET /api/samples/:name` still work.
- `POST /api/triage` without a visitor key answers `503 {"error":"<setup message>","setup":true}` and runs nothing. With a visitor key in the `X-TriageForge-Gemini-Key` header it runs that one triage on Gemini with that key.

Set the key and restart `npm start` to leave setup mode.

### Add source files next to the logs (optional)

You can give the root-cause agent your code as well as your logs. It can then list and read those files with two tools (`list_source_files`, `read_source_file`) through Gemini function calling, and cite the faulty file and line as evidence. The verifier's evidence check then looks that line up in the file you gave.

To try this without your own files, press **Try a sample: Node/TypeScript** or **Try a sample: Python** on the page: each loads a small bundled project from `data/try-samples/` and its failing log (served by `GET /api/try-samples/:name`) in Logs + code mode; nothing is sent until you press Run triage, and then it goes to Google Gemini like any other run.

- **Page:** pick files or a `.zip` of your project in **Upload code**. A `.zip` is sent as base64 and unpacked on the server; any other file is read by the browser as text (bytes that are not valid UTF-8 become `�` there instead of being skipped).
- **Page send mode:** the page starts in **Logs + code**; switch to **Logs only** to send no source files (the upload is then disabled and the page reads no file from it, also on the stack-answer follow-up). In Logs + code the files go to Google Gemini, and on the free tier Google may use them to improve its products. This is checked by `test/ui-send-mode.test.ts`, which runs the real `public/app.js` on a fake DOM (`tests/support/fakeDom.ts`), not in a real browser. The choice is not saved.
- **CLI:** add `--src <folder|file|.zip>` (more than once if you like). A folder is read recursively (at most 2000 files per folder); `node_modules`, `.git`, `dist`, `build`, `vendor`, `__pycache__` and `.venv` are not entered, and symlinks are not followed. Paths are sent relative to the folder with `/` separators; a single file or `.zip` is sent under its file name. Files over 800,000 bytes are skipped before they are read, and files with a NUL byte or bytes that are not valid UTF-8 are skipped; each skip prints one `skipped <file>: too large|binary` line on stderr. A `--src` without a value prints the usage and exits with code 2; a `--src` path that cannot be read prints `cannot read --src <path>: ...` and exits with code 1.

  ```powershell
  npm run triage -- app.log --src .\my-service\src
  npm run triage -- app.log --src my-service.zip
  ```
- **API:** `POST /api/triage` with `{"files": [...], "sources": [{"path": "src/db/pool.ts", "content": "..."}, {"path": "project.zip", "zipBase64": "UEsDB..."}]}` (section 6 lists the rules). `sources` needs at least one log in `files`.
- **Fix it:** when you add source files, the fix proposer may also return exact code edits (`fix.edits`: `file`, `find`, `replace`) for those files. On the page, a fix with edits shows a **Fix it** button (enabled when you uploaded a `.zip`) that downloads `fixed.zip`. `POST /api/fix` with `{"zipBase64": "...", "edits": [...]}` applies them to your uploaded `.zip` and answers `fixed.zip`, in which only the edited files change (every other entry keeps its bytes); `422` lists the edits that could not be applied. It uses the same edit step as the local fix step (`src/fix/applyEdits.ts`): an edit whose text is not found exactly once or that contains a masked placeholder (such as `[SECRET_1]`) is not applied, and a file's BOM and CRLF line endings are kept. It never calls Gemini, needs no key and stores nothing. Gemini can be wrong, so review the change before you use the fixed code.
- **Patch view:** when you uploaded code and a patch could be built from the fix's edits (`fix.patch`), the page shows that unified-diff patch next to the diagnosis with a **Download patch** button, which saves it as `triageforge-fix-<rank>.patch` in the browser without a server call (checked by `test/ui-upload-code.test.ts` on the fake DOM).

Limits and what is skipped: at most 300 source files, 200,000 characters per file and 3,000,000 in total; a zip may hold at most 2000 entries and 20,000,000 bytes once unpacked (the real unpacked size counts, so a zip bomb is stopped); only stored and deflate entries; zip64 and encrypted entries are not supported. Binary files (a NUL byte in the first 8 KB; for zip entries and CLI files also bytes that are not valid UTF-8), files in the folders above, unsafe paths (`..`, absolute paths, drive letters), duplicate paths and files with the same name as a log are skipped. An unreadable zip is not an error: it is listed as skipped (`bad_zip`) and the run goes on with the logs. On the page and the API the whole request still has to fit in `TRIAGEFORGE_MAX_BODY_BYTES` (default 2 MB), and base64 makes a zip about a third bigger; the CLI calls triage directly, so that body limit does not apply there. The `source_files` trace event lists how many files were kept and which were skipped and why, never their content. The agent only sees a list of paths and line counts until it reads a file, and reads at most 120 lines per call within the same budget of 6 tool calls.

**Privacy:** source files are sent to Google Gemini like the logs. Secrets, e-mail addresses and IPs in them are masked the same pattern-based way, and lines that look like prompt injection are filtered, but masking can miss things. On Gemini's free tier, Google may use what is sent to improve its products, so only add code you are allowed to share. TriageForge only reads the code you add and never runs it or its tests; the page says, next to the code upload and next to the key box, that running tests happens only on your own machine and that code, logs and a key you enter go to Google Gemini.

### Your own Gemini key (optional, per run)

The page has an optional field **Your Gemini API key (optional)** above the Run button. It is shown when `/health` says `"userKey": true`, which `npm start` sets in both live and setup mode.

- The key is sent only in the `X-TriageForge-Gemini-Key` request header of that one `POST /api/triage`. The server builds a Gemini model with it for that run only; that run never uses the server's own key. The next run without the header uses the server key again (or gets `503` in setup mode).
- It is never saved: the page does not put it in `localStorage`, `sessionStorage`, cookies or the URL, and clears the field once the request was sent. The server does not write it to disk, does not log it (an error stack that contains it is printed with the key replaced by `[redacted]`), and it is not in the response, the trace, the memory snapshot or a trace export.
- It works in setup mode, so a visitor can try TriageForge on a server that has no key of its own.
- The key must be 20-128 letters, digits, `_` or `-` (as from https://aistudio.google.com/apikey); anything else gets `400` with a plain message, and the key is never echoed.
- The daily limits still apply: a run with your own key counts like any other run.
- On Gemini's free tier, Google may use what is sent to improve its products. This applies to runs with your own key too.

`test/user-key.test.ts` checks this against a local fake Gemini server: the fake sees only the visitor key on that run and never the server key, and the key is not in the response, the server's stdout/stderr, the trace export or any file written during the test.

### Run your own tests

`npm run triage -- --repo <path> --test "<test command>"` runs your own test command in your project and sends the failures to the five agents (`src/localTests.ts`). For example:

```powershell
$env:GEMINI_API_KEY = '<your key>'
npm run triage -- --repo C:\code\my-service --test "npm test"
```

- **The tests run only on your machine.** The command is run with a shell, in the `--repo` folder, exactly as you typed it. It can be any shell command, so only run commands you trust. Both flags are required (`--repo=<path>` and `--test=<cmd>` also work), and they cannot be mixed with log file names or `--src` (that is a usage error, exit code 2).
- **The key is not passed to the test process.** `TRIAGEFORGE_GEMINI_API_KEY` and `GEMINI_API_KEY` are removed from the environment the test command gets. Without a key, the command prints which variable is missing, exits with code 2 and does not run your tests.
- **Timeout.** The test command may run for at most 300 s. After that the whole process tree is killed and the run is triaged as timed out.
- **All tests pass** (exit code 0, no timeout): it prints `All tests passed; nothing to triage.`, exits 0 and sends nothing to Gemini.
- **Tests fail:** it builds `test-output.log` (the command, exit code, timeout status and duration, then the test output; only the last 200,000 characters are kept, and failure lines such as `not ok`, `AssertionError` or `Error:` are marked `ERROR` so the log parser counts them). It collects up to 8 source files the output points at (stack-trace paths, `file://` URLs, Python `File "x.py"` lines) plus one level of their relative imports, so the code under test is included even when the stack names only the test file. Only regular text files inside the repo are used: never files under `node_modules`, `.git`, `dist`, `build`, `vendor`, `__pycache__`, `.venv` or `venv`, never binary files, and never files over 800,000 bytes. Each file goes in twice: as an attachment cut to 4000 characters, and with its full text as a source file that the root-cause agent can list and read (the same as `--src`).
- **What is sent to Gemini:** only `test-output.log` and those collected source files. They go through the usual `triage()` pipeline, so they are masked (section 6) and then **sent to Google Gemini**. On Gemini's free tier, Google may use what is sent to improve its products, so do not run this on code or output you are not allowed to share.
- **Fix, re-test and fixed copy** (`src/fix/localFix.ts`). The fix proposer may add code edits (an exact `find` text and its `replace` text in one of the source files it was given). After the diagnosis, the command takes up to 3 fixes that have edits, best rank first, and for each one: copies your repo (without `.git`; symlinks are copied as links) to a sibling folder `<repo>.triageforge-tmp-<random>`, applies the edits there (an edit whose text is not found exactly once, that names a file outside the copy, a symlink or a file that does not exist, or that contains a masked placeholder is skipped), and runs your test command again in that copy (same 300 s timeout, still without the key). If the tests pass (exit code 0), the copy is moved to `<repo>-fixed` (or `<repo>-fixed-2`, `-fixed-3`, ... if that exists) and no further fix is tried. If they fail, the copy is deleted and the next fix is tried. **Your repo itself is never changed.** stderr shows one `Trying fix #<rank> ...` line per fix and then exactly one of: `Fixed: the tests pass after fix #<rank> "<title>". Fixed copy written to <folder>; ...`, `Not fixed: the tests still fail after <n> tested fix(es); <m> fix(es) could not be applied; no copy written.` (or `Not fixed: none of the <n> proposed fixes could be applied; ...` when no edit applied; no `-fixed` or temporary folder is left), or `No code edits were proposed, ...` (nothing is copied or run). Note that the re-run executes your test command a second time (once per fix tried) on your machine, and that Gemini can be wrong: passing tests show only that your tests pass, so review the diff before you use the fixed copy.
  Stopping the command (Ctrl-C) while the tests re-run can leave a `<repo>.triageforge-tmp-*` folder next to your repo; it is safe to delete.
- **Re-test report in the result.** The fix step runs as the last step of `triage()` (the verifier's `verifier.run_tests` tool), so the printed JSON reports it: `retest` holds the failing run (`before`), one entry per fix tried (`runs[]`: rank, title, the files changed, edit errors and the re-run's `passed`, `exitCode`, `timedOut`, `durationMs` and the last 2000 characters of output, or `null` when no edit could be applied), `status` (`fixed`, `not-fixed` or `no-edits`), `fixedBy` (the rank whose patch passed) and `error` (set when the fix step itself failed). Each tried diagnosis gets `verification.tests: {before: "fail", after: "pass" | "fail" | "not_run", exitCode}` (only when it has a verifier verdict). The trace records the failing run and each re-run as `verifier.run_tests` tool events (`input.phase` is `before` or `after_patch`). Test output and every other string there are masked with the run's masker (section 6) before they reach the trace or the result. A failure of the fix step is reported there and never fails the triage.
- **Output.** stdout gets the `TriageResult` JSON (the ranked diagnosis, trace and memory), stderr the progress lines (`Running tests: ...`, the files sent, the `Trying fix #<rank> ...` lines while the tests re-run), then `Top diagnosis: <summary>` and the fix step's outcome line above. Exit codes: 0 diagnosis printed or all tests passed, 1 the triage failed, 2 usage error (missing flag, repo not a directory, empty command, mixed with log files or `--src`) or no key. The exit code of your tests and the result of the fix step do not change the exit code of the command.

`test/local-tests.test.ts` runs this on a tiny project in `fixtures/tiny-failing/` with one failing test (`checks/math-check.mjs`; kept outside `test/` so `npm test` does not run it), against a local fake Gemini server. It checks that the fake server received the real failing test output and the broken source (also listed as a source file for the root-cause agent), that the ranked diagnosis names the broken function, that passing tests send no request, that without a key the tests do not run, that the key does not reach the test process, and the timeout. `tests/localFix.test.ts` builds a tiny project (`math.js` with a broken `add`, a plain `check.js`) in a temporary folder and checks the fix step: a working edit gives `<proj>-fixed` with the fixed `math.js` while the original stays unchanged; edits that still fail leave no `-fixed` or temporary folder; no edits copy and run nothing; and, end to end through `runLocalTestTriage` with a fake Gemini `fetch`, the root file `math.js` reaches the fix proposer and stderr says `Fixed:`. `tests/retest.test.ts` runs the same kind of project end to end with a fake Gemini `fetch`: after the patch the failing check passes, the trace holds a `before` run with `passed: false` and a later `after_patch` run with `passed: true`, `verification.tests` is `{before: "fail", after: "pass", exitCode: 0}`, the result matches the `TriageResult` schema, a fake key printed by the check is masked, and a wrong patch gives `after: "fail"` and `retest.status: "not-fixed"`.

### Replay a saved run

- After a run finishes, press **Download trace**. The page posts the run result to `POST /api/trace/export`, and the browser saves the answer as `triageforge-trace-<runId>.json`: the full result of that run (every agent step, tool call and tool result, and the ranked diagnosis) in the `triageforge-trace` format, **version 2**. The server first checks the result against the `TriageResult` schema.
- The file carries `integrity: {algorithm: "sha256", digest}`: the SHA-256 of the result's canonical JSON (keys sorted). This is an unkeyed checksum, **not a signature**: it catches a file that was edited or damaged after export, but anyone who edits the result can also compute a new digest, so it does not prove who made the file.
- To look at it again, either pick the file with **Load trace (.json)** or paste its JSON into the box and press **Load pasted trace** (up to 10 MB). Both send the text unchanged to `POST /api/trace/load`, which checks it on the server: the envelope (format, version 2, `exportedAt`, `integrity`, no extra keys), the full `TriageResult` schema, the digest, and that trace steps and diagnosis ranks are numbered 1..n in order. A broken or tampered file is rejected with a clear message under the load controls (for example `Integrity check failed: the result was changed after it was exported.` or `This trace file uses version 1, which has no integrity check. Download the trace again.`), and no replay starts.
- An accepted file opens in the trace panel with a banner and **Previous**, **Next step** and **Show all** buttons. Each step is revealed in order with a short label (for example `log_analyst chose tool grep_logs (call 1)`); the diagnosis appears at the last step. Starting a new run leaves the replay.
- Export, load and replay never call Gemini and do not count against the daily limits: a replay only shows the recorded output of an earlier real Gemini run. They work without a key, in setup mode, too.

### macOS / Linux

The same steps work in any shell. For the health check, use `curl http://localhost:3000/health`.

```sh
node --version
git clone https://github.com/25f3004292/triageforge.git triageforge && cd triageforge
npm install
GEMINI_API_KEY=<your key> npm start
```

## 2. Windows troubleshooting

| Problem | Fix |
| --- | --- |
| `npm : File ...\npm.ps1 cannot be loaded because running scripts is disabled` | Run `npm.cmd install` / `npm.cmd start` instead, or allow local scripts once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |
| A Windows Defender Firewall prompt appears on `npm start` | The server binds to `0.0.0.0` (all interfaces) by default. You can cancel the prompt and still use localhost, or bind to loopback only: `$env:HOST="127.0.0.1"; npm start` |
| `EADDRINUSE` (port 3000 in use) | Find the process: `Get-NetTCPConnection -LocalPort 3000 \| Select-Object OwningProcess`, then stop it or use another port: `$env:PORT=3001; npm start` (and open http://localhost:3001) |
| `curl` prints an HTML-like object or asks for `Uri` | In Windows PowerShell 5.1, `curl` is an alias for `Invoke-WebRequest`. Type `curl.exe` to use real curl, or use `Invoke-RestMethod` |

`$env:` settings last only for the current PowerShell window.

## 3. Architecture

```mermaid
flowchart TD
  IN["Logs: paste, upload files, or bundled sample (public/app.js)"] --> UI["Web UI (public/index.html, app.js, render.js)"]
  UI -->|"POST /api/triage"| SRV["HTTP server (src/server.ts)"]
  SRV --> ORCH["triage() orchestrator (src/orchestrator/orchestrator.ts)"]

  subgraph PIPE["Pipeline, in order"]
    direction TB
    S1["guardrail: sanitize_input"] --> S1M["guardrail: mask_sensitive"]
    S1M --> S2["tool: parse_logs (+ parse_logs_fallback)"]
    S2 --> S3["guardrail: prompt_injection_filter"]
    S3 --> A1["agent: router"]
    A1 --> S4["tool: select_entries (+ select_entries_fallback)"]
    S4 --> A2["agent: log_analyst"]
    A2 --> A3["agent: root_cause"]
    A3 --> A4["agent: fix_proposer (at the same time as the checks)"]
    A3 --> T1["tools: grep_logs, correlate_timeline, check_config_diff, check_evidence"]
    T1 --> A5["agent: verifier"]
  end

  ORCH --> S1
  A4 --> RES
  A5 --> RES["TriageResult: ranked diagnosis + trace + memory"]
  RES --> SRV

  subgraph MODEL["Agent model stack"]
    direction TB
    RM["withResilience: timeout + retry (src/resilience/resilientModel.ts)"] --> FM["withFaults: injected faults (src/resilience/faults.ts)"]
    FM --> GM["GeminiTriageModel (src/models/geminiTriageModel.ts)"]
    GM --> GP["GeminiProvider: REST generateContent (src/models/gemini.ts)"]
    GP --> PM["TRIAGEFORGE_MODEL (default gemini-3.8-flash)"]
    PM -->|"limit, overload or timeout"| FB["Second choice: gemini-3.5-flash-lite"]
  end

  A1 -.-> RM
  A2 -.-> RM
  A3 -.-> RM
  A4 -.-> RM
  A5 -.-> RM

  A2 -.->|"function calls, max 6 calls per agent"| AT["Agent tools: grep_logs, correlate_timeline, check_config_diff (src/tools/agentTools.ts)"]
  A3 -.->|"function calls, max 6 calls per agent"| AT
  A5 -.->|"function calls, max 6 calls per agent"| AT

  PIPE <--> MEM[("MemoryStore (src/memory/store.ts)")]
  PIPE --> TR[["Trace: one event per step (src/orchestrator/trace.ts)"]]
  AT -.->|"each model-chosen call recorded as a tool event"| TR
  TR --> RES

  subgraph REPLAY["Trace export and replay (never calls Gemini)"]
    direction TB
    EXP["POST /api/trace/export (src/replay/traceFile.ts)"] --> FILE[/"Downloaded triageforge-trace-#lt;runId#gt;.json"/]
    FILE --> LOAD["POST /api/trace/load (src/replay/traceFile.ts checks)"]
    LOAD --> RP["Step-by-step replay (public/replay.js)"]
  end
  UI -->|"Download trace"| EXP
  UI -->|"Load trace (.json) or Load pasted trace"| LOAD
  RP --> UI

  subgraph NW["Entry points"]
    direction TB
    SERVE["npm start (src/serve.ts)"] --> SEL["selectProvider (src/models/select.ts)"]
    CLI["npm run triage (src/cli.ts)"] --> GM
    CLI -->|"--repo, --test"| LT["Local test run (src/localTests.ts): your tests, then test-output.log + source files"]
  end
  LT --> ORCH
  SEL -->|"key set: live"| GM
  SEL -->|"no key: setup mode, POST /api/triage 503"| SETUP["Setup page (SETUP_MESSAGE)"]
```

`npm start` uses `selectProvider`: with a Gemini key the server runs every agent on `GeminiTriageModel`; without one it starts in setup mode, shows the setup message and runs nothing. `npm run triage` always uses Gemini and stops with exit code 2 when no key is set. Every tool call an agent's model chooses is recorded as a `tool` event in the trace. **Download trace** sends the finished result to `POST /api/trace/export` and saves `triageforge-trace-<runId>.json`; **Load trace (.json)** or **Load pasted trace** sends a file back to `POST /api/trace/load`, which checks it, and `public/replay.js` steps through the recorded run. Export, load and replay never call Gemini.

### Module map

| Path | Responsibility |
| --- | --- |
| `src/serve.ts` | Process entry for `npm start`: loads the config, starts the server, closes it cleanly on SIGINT/SIGTERM |
| `src/server.ts` | `node:http` server: the UI files, `/health`, `/api`, `/api/samples`, `/api/samples/:name`, `POST /api/triage`, `POST /api/trace/export`, `POST /api/trace/load`, `POST /api/fix` (`src/fix/applyFix.ts`), body and file limits |
| `src/replay/traceFile.ts` | Trace file format version 2: `canonicalJson`, the SHA-256 `resultDigest` (a checksum, not a signature), `buildTraceFile` and `checkTraceFile` (envelope, `TriageResult` schema, digest, step order) |
| `src/orchestrator/orchestrator.ts` | `triage()`: runs the guardrails, tools and agents in order and assembles the `TriageResult` |
| `src/orchestrator/trace.ts` | Trace recorder (one `TraceEvent` per step) and per-run state |
| `src/memory/store.ts` | Shared, versioned run memory (`tool:*`, `agent:*`, `verify:*` keys) |
| `src/agents/base.ts` | Shared agent runner: prompt, tool loop (function calls, limits), JSON parse, schema validation, repair loop |
| `src/agents/router.ts`, `logAnalyst.ts`, `rootCause.ts`, `fixProposer.ts`, `verifier.ts` | The five agents |
| `src/tools/logParser.ts` | Log parser (JSON, ISO, syslog, nginx formats; never throws) |
| `src/tools/verifyTools.ts` | Verification tools: `grepLogs`, `correlateTimeline`, `checkConfigDiff`, `checkEvidence` |
| `src/tools/agentTools.ts` | The tools the agents call themselves: declarations, argument checks, result trimming, the per-run `ToolBudget` (call and token limits) |
| `src/tools/logSignals.ts` | Pure helpers the tools share: category patterns, change keywords, config-diff parsing |
| `src/guardrails/sanitize.ts`, `injection.ts` | Input sanitizer and prompt-injection filter |
| `src/guardrails/mask.ts` | Masks secrets, e-mail addresses and IP addresses before anything reaches the model |
| `src/guardrails/rateLimit.ts` | Daily run limits for `POST /api/triage` (per visitor and in total) |
| `src/resilience/` | Timeout, retry with backoff, fault injection |
| `src/schema/schemas.ts`, `validate.ts` | JSON schemas for every agent output and the result, plus a small validator |
| `src/config.ts`, `src/runtime.ts` | Environment variable parsing |
| `src/models/` | Provider layer: `GeminiProvider` (REST `generateContent`), `GeminiTriageModel` (what the agents call), `selectProvider` (live or setup), `SETUP_MESSAGE` |
| `src/cli.ts` | `npm run triage -- <files> [--src ...] [--stack ...]`: runs `triage()` on Gemini and prints the `TriageResult` JSON (asks the stack question on a terminal, section 5); with `--repo`/`--test` it hands over to `src/localTests.ts` |
| `src/localTests.ts` | `npm run triage -- --repo <path> --test "<cmd>"`: runs the user's test command locally (without the key in its environment, 300 s timeout), collects the source files the output points at, and sends `test-output.log`, those files as attachments and their full text as source files through `triage()`; then runs the local fix step |
| `src/fix/localFix.ts` | Local fix step: applies a fix's code edits to a copy of the repo, re-runs the tests there and keeps the copy as `<repo>-fixed` only when they pass (the repo itself is never written) |
| `src/fix/unifiedDiff.ts` | Git-style unified diffs: a diagnosis fix with code edits also carries `fix.patch`, derived from the model's edits (the model never writes it) and left out when masked secrets are near the change |
| `src/fix/applyEdits.ts`, `src/fix/applyFix.ts` | The shared find/replace step for code edits (placeholders refused, BOM and CRLF kept); `applyEditsToZip` uses it to build the `fixed.zip` of `POST /api/fix`, in which unchanged entries keep their bytes |
| `public/` | Web UI: plain HTML, CSS and ES modules, no build step |
| `eval/` | `npm run eval` harness |

## 4. Design

**Pipeline.** `triage({ files })` runs the following steps in this order. Each step is recorded as a trace event.

1. `sanitize_input` (guardrail): cleans file names and text and enforces size limits (see section 6).
1. `mask_sensitive` (guardrail): records how many secrets, e-mail addresses and IP addresses were replaced with placeholders. The masking itself runs on every file's name and content before `sanitize_input` and once more on its output (see section 6), so every later step only sees masked text.
2. `parse_logs` (tool): parses every `.log` file. Other files (for example `config.diff`) become attachments. If the parser throws, each file is parsed alone and the failing ones are skipped (`parse_logs_fallback`).
3. `prompt_injection_filter` (guardrail): replaces instruction-like lines with `[filtered: possible prompt injection]` before any agent sees them.
4. `router` (agent): picks the relevant files and suspected failure categories. It shares the category definitions in `src/agents/categories.ts` with `root_cause`.
5. `select_entries` (tool): keeps WARN/ERROR/FATAL entries and change-like INFO/DEBUG/UNKNOWN entries, at most 60 entries with at most 15 change entries. If this step throws, the first 20 sampled error entries are used instead (`select_entries_fallback`). Before the caps, repeated lines (same file, service and level, differing only in numbers, timestamps or ids) are collapsed into one entry with a `repeats` count, here and in the router's error sample, so the agents get fewer tokens; `grep_logs` and the evidence checks still use every line.
6. `log_analyst` (agent): groups entries into findings and a timeline summary. It may call tools first (see "Agents choose their tools" in section 5).
7. `root_cause` (agent): ranks hypotheses (category + service) with a confidence and evidence lines. It may call tools first.
8. `fix_proposer` (agent): proposes one fix (title, steps, risk) per hypothesis. It runs at the same time as steps 9 and 10, because they do not need each other.
9. Tools, per hypothesis: `grep_logs` (at most 10 matches), `correlate_timeline`, `check_config_diff`, `check_evidence`. The orchestrator runs these tools, not the agents, and stores each result in memory as `verify:<index>`.
10. `verifier` (agent): reads the hypotheses and checks back from memory (and may call tools itself) and gives each one a verdict: `confirmed`, `rejected` or `inconclusive`. Rejected hypotheses move to the end of the ranking.
11. `verifier.run_tests` (tool, local `--repo`/`--test` mode only): one event for the original failing test run, then one per fix tried after its patch was applied to a copy of the repo and the tests were re-run (section 1). Not run for pasted or uploaded logs.

**Structured JSON and the repair loop.** Every agent must reply with JSON that matches its schema in `src/schema/schemas.ts` (`RouterOutput`, `LogAnalystOutput`, `RootCauseOutput`, `FixProposalOutput`, `VerifierOutput`). `runAgent` (`src/agents/base.ts`) parses the reply, cuts quoted log lines to 300 characters, and validates it. If the reply is not valid JSON or does not match the schema, the agent is called again with the validation errors in its prompt (`repairErrors`). An agent gets 3 attempts by default. A failed attempt is traced as `retried`, and the last failed attempt as `error`.

**Shared state and memory.** The agents and tools share one `MemoryStore` per run. Every write is deep-copied and kept in order with a version, the writer, and the trace step it followed. Keys follow `tool:<name>`, `agent:<name>` and `verify:<index>`. The verifier reads its input back from memory, not from local variables. The complete write log is returned in `result.memory`, so you can inspect the state of a run step by step.

**Replayable trace.** `result.trace` is an ordered list of `TraceEvent {seq, kind (tool|agent|guardrail), name, status (ok|retried|error|fallback), startedAt, durationMs, input, output, error, model?, usage?}`. Every agent attempt, tool call, retry and fallback is in it. A tool call the model chose is a `tool` event whose `input` is `{agent, call, chosenBy: "model", args}` and whose `output` is the result sent back to the model (or `error` when the arguments were rejected); an agent event's `input.toolCalls` counts the calls in that attempt. The UI's "Agent trace" panel renders it and shows the agent and call number after the name of each model-chosen tool call.

**Model, tokens and time per step.** Each agent attempt that got a model reply carries `model` (the Gemini model id that answered, for example `gemini-3.5-flash-lite` after a 429 on the first choice) and, when Gemini reported it (`usageMetadata`), `usage: {inputTokens, outputTokens}`. Every event has `durationMs`. The trace panel shows the model, the tokens and the time on each agent step, and the result line shows the run's token totals from `stats.tokens`, the sum over all agent attempts with usage, retried attempts included (`{input: 0, output: 0}` when none reported usage). The same input always gets the same `runId` (`run-` plus an FNV-1a hash of the file names and contents).

**Output schema** (`TriageResult`):

| Field | Content |
| --- | --- |
| `version` | `1` |
| `runId` | Deterministic run id |
| `model` | Model id that answered the router (for example `gemini-3.8-flash`) |
| `files` | Sanitized file names |
| `diagnosis` | Ranked `Diagnosis[]`: `{rank, category, service, summary, confidence, evidence[{file,line,excerpt}], fix{title,steps,risk} \| null, verification{verdict,reasons} \| null}` |
| `trace` | `TraceEvent[]` (see above) |
| `stats` | `{files, entries, errors, durationMs, tokens: {input, output}}` |
| `memory` | `{runId, writes[{key, version, writer, step, value}]}` |
| `guardrails` (optional) | `{sanitized, injections, retries, timeouts, rateLimited, fallbacks, masked: {secrets, emails, ips}}` |
| `injectedFaults` | Faults the fault switch actually fired: `[{agent, kind, note}]`, for example `log_analyst: one injected HTTP 429; retried against the real model`. Always present; `[]` when none fired |
| `retest` (optional, local `--test` mode only) | `{command, before, status, fixedBy, outputDir, runs[{rank, title, applied, errors, result}], error}`: the failing test run and the re-run after each patch (masked). Absent for pasted or uploaded logs |
| `diagnosis[].verification.tests` (optional, local `--test` mode only) | `{before: "fail", after: "pass" \| "fail" \| "not_run", exitCode}` for each diagnosis whose patch was tried |

Categories: `resource-exhaustion`, `config`, `certificate`, `disk`, `dependency`, `memory`, `code` (a bug in the service's own code), `other`.

## 5. Model and tool integrations

**Google Gemini (the only model).** `GeminiTriageModel` (`src/models/geminiTriageModel.ts`) sends each agent's real system text and prompt (instructions plus its fenced JSON input) to `GeminiProvider` (`src/models/gemini.ts`), which calls the Gemini REST `generateContent` API through `fetch` with `responseMimeType: application/json`. The key travels only in the `x-goog-api-key` header; it is never in a URL, log, error message or trace. The default model is `gemini-3.8-flash` (`TRIAGEFORGE_MODEL` overrides it). When it is at its limit (429), overloaded (503) or too slow, the request goes to `gemini-3.5-flash-lite` (tool calls made so far are retold as text) and the first model is left alone until its `Retry-After` is over (without one 60 s, doubled after each failure in a row; at most an hour); if that is also rate limited, `withResilience` retries after the server's `Retry-After` (or `RetryInfo`) delay. A request times out after `TRIAGEFORGE_LLM_TIMEOUT_MS` (default 60 s; when there is a second model, the first one gets at most 20 s of it and the second one 25 s, and a stalled request is sent again) and the resilience timeout is 5 s longer, so the provider's own abort fires first. Safety blocks, empty answers and non-JSON bodies are errors; broken JSON inside the answer text goes to the repair loop below. `tests/geminiTriage.test.ts` runs all five agents against a local fake Gemini server and shows that each agent's answer is the HTTP reply, that a changed reply changes the diagnosis, and that 429, timeouts and broken JSON are handled. On Gemini's free tier, Google may use the data you send to improve its products, so do not send secrets.

The agents call the model through two wrappers. `withResilience` (`src/resilience/resilientModel.ts`) adds the timeout and retries. Inside it, `withFaults` (`src/resilience/faults.ts`) injects faults only when the fault switch is on. `triage()` has no default model: the caller always passes one.

**Provider selection.** `selectProvider` (`src/models/select.ts`) is used by `npm start` (`src/serve.ts`) and `main()`. It has two outcomes:
- `live`: `TRIAGEFORGE_GEMINI_API_KEY` or `GEMINI_API_KEY` is set. `/health` and `/api` report `mode: live` and the model id, and every request uses a 65 s resilience timeout with real retry waits.
- `setup`: no key is set. The server has no model of its own; it runs Gemini only for a run that brings a visitor's own key in the `X-TriageForge-Gemini-Key` header. See "Without a key: setup mode" in section 1.

`npm run triage -- <files> [--src <folder|file|.zip>]` and `npm run triage -- --repo <path> --test "<cmd>"` (`src/cli.ts`) always use Gemini: without a key they print the missing variable names, make no request (and run no tests) and exit with code 2.

**Fault switch.** The **Inject faults** toggle in the UI (`"faults": true` in the request body) makes exactly two real Gemini calls fail once: the log analyst's call gets one injected HTTP 429 (retried after 1 s) and the root-cause agent gets one malformed reply (repaired by the repair loop). Both retries go to the real model, so the final diagnosis still comes from Gemini. Each fault that fired is listed in `result.injectedFaults` with a note, and the page shows those notes in a visible notice.

**Agents choose their tools (Gemini function calling).** The log analyst, root-cause and verifier agents get three tools as Gemini function declarations (`src/tools/agentTools.ts`):
- `grep_logs {patterns: 1-20 strings of 1-200 chars, service?, max?: 1-50, default 10}`: literal, case-insensitive search over the full logs.
- `correlate_timeline {category, service}`: when the first and last errors, the category signal and the first change event happened, and whether they came before the first error.
- `check_config_diff` (no arguments): compares the logs with the diff attachments.

With tools, the request carries `tools: [{functionDeclarations}]` and `toolConfig.functionCallingConfig.mode` (`AUTO`, or `NONE` once a limit is reached) and, except on `gemini-3.5-flash-lite`, no `responseMimeType`; without tools the request is unchanged. The tool loop in `runAgent` (`src/agents/base.ts`) works like this: when Gemini answers with `functionCall` parts, the agent runs each call, sends the results back as `functionResponse` parts (the model's own turn is echoed unchanged, so its thought signatures stay intact) and calls the model again, until the model replies with text. That text is the agent's final JSON answer and goes through the usual schema check and repair loop. Arguments are checked; bad arguments or an unknown tool name give `{error}` back to the model instead of throwing. Results longer than 8000 characters are trimmed and marked `truncated: true`. Log lines flagged by the prompt-injection filter come back as the placeholder.

Limits: each agent may make at most **6 tool calls per run** (counted across its retries and the fallback model), and the whole run has a **token limit** (`TRIAGEFORGE_MAX_RUN_TOKENS`, default 200000), counted from the usage Gemini reports on the tool-using agents' replies (`totalTokenCount`, thinking tokens included). After a limit is reached, further calls are answered with `{error: "tool call limit reached: give your final JSON answer now"}` (or `token limit reached: ...`), the next request uses mode `NONE`, and a `tool_call_limit` or `token_limit` guardrail event (status `fallback`) is recorded once per agent. If the model still asks for tools after that, the attempt fails and the repair loop takes over; one attempt sends at most 8 requests. Once a request carries an echoed model turn (after the first tool call), a 429 is retried on the same model instead of switching to the second-choice model. `tests/toolCalling.test.ts` shows against a local fake Gemini server that a requested call is run and its result sent back, and that a model that keeps calling is stopped at the limit.

**Source-reading tools (root-cause agent only, when you add source files).** `src/tools/sourceTools.ts` adds two more function declarations to the root-cause agent's toolbox:
- `list_source_files {contains?, max?: 1-200, default 100}`: paths and line counts.
- `read_source_file {path, startLine?, endLine?}`: up to 120 numbered lines (each cut at 300 chars) and `nextStartLine` to read on. An unknown or ambiguous path gives an error that tells the model to call `list_source_files`.

The files are unpacked and filtered by `buildSourceTree` (`src/tools/sourceFiles.ts`, zips by `src/tools/zip.ts` with `node:zlib`, no extra package). Evidence that cites a source path is checked against that file: the line must exist and the excerpt must be on it, otherwise the repair loop asks the model again. Without source files, the requests, the tools and the trace are exactly the same as before.

**Tools** (`src/tools/`, run by the orchestrator):
- `parseLogBundle` (`parse_logs`): JSON lines, ISO-timestamp lines, Postgres stderr, syslog and nginx access/error logs. Lines it does not recognise become `unknown` entries.
- `selectEntries` (`select_entries`).
- `grepLogs` (`grep_logs`): category patterns over the full logs.
- `correlateTimeline` (`correlate_timeline`).
- `checkConfigDiff` (`check_config_diff`): compares the logs with diff attachments.
- `checkEvidence` (`check_evidence`): checks that each cited file, line and excerpt really exists.

**Environment variables.** A `.env` file is not loaded. Set variables in the shell, for example `$env:PORT=3001` in PowerShell or `export PORT=3001` in sh. Do not commit keys.

| Variable | Default | Used by | Effect |
| --- | --- | --- | --- |
| `PORT` | `3000` | HTTP server | Integer `0`-`65535` (`0` = any free port). Any other value means `3000`. |
| `HOST` | `0.0.0.0` | HTTP server | Interface to bind. Empty means `0.0.0.0`. |
| `TRIAGEFORGE_GEMINI_API_KEY` / `GEMINI_API_KEY` | unset (**required**) | HTTP server, `npm run triage`, `npm run eval` | Google Gemini key (free at https://aistudio.google.com/apikey). The first one that is set wins. It is sent only in the `x-goog-api-key` header and never logged or printed. Unset: the server runs in setup mode (`POST /api/triage` returns `503`), the CLI exits 2 and the eval exits 1. |
| `TRIAGEFORGE_MODEL` | `gemini-3.8-flash` | HTTP server, `npm run triage`, `npm run eval` | Gemini model id. The second choice is always `gemini-3.5-flash-lite`. It answers when the first model is at its limit (429), overloaded (503) or too slow. |
| `TRIAGEFORGE_LLM_TIMEOUT_MS` | `60000` | HTTP server, `npm run triage`, `npm run eval` | Timeout of one Gemini request. An invalid or non-positive value means the default. |
| `TRIAGEFORGE_EVAL_BASE_URL` | unset (Google's endpoint) | `npm run eval` | Base URL of the Gemini API for the eval. The tests point it at a local fake server. Leave it unset for real runs. |
| `TRIAGEFORGE_EVAL_REPORT_DIR` | unset (`reports/`) | `npm run eval` | Folder where the eval writes `eval-report.json` and `eval-report.md` (a relative path is resolved from the current directory). The previous `eval-report.json` in this folder is read first and compared with the new run. The tests set it to a temp dir. |
| `TRIAGEFORGE_EVAL_CONCURRENCY` | `1` | `npm run eval` | How many samples run at once (1–8; other values mean 1). When Gemini answers 429, every sample waits for the server's retry-after (30 s when none is given, at most 120 s) before its next agent call; on the free tier keep it low. |
| `TRIAGEFORGE_GEMINI_BASE_URL` | unset (Google's endpoint) | HTTP server | Base URL of the Gemini API for the server. The tests point it at a local fake server; leave it unset for real runs. |
| `TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY` | `10` | HTTP server | Runs of `POST /api/triage` per visitor per UTC day. `0` = no limit. An empty, invalid or negative value means the default. |
| `TRIAGEFORGE_RUNS_PER_DAY` | `100` | HTTP server | Runs of `POST /api/triage` per UTC day for the whole server. `0` = no limit. An empty, invalid or negative value means the default. |
| `TRIAGEFORGE_TRUST_PROXY` | unset (`0`) | HTTP server | Number of proxies in front of the app: an integer `0`-`10`, or `true` (any case) for `1`. With `N` > 0 the visitor id is the `X-Forwarded-For` entry `N` places from the right (the address the outermost trusted proxy saw), or the leftmost entry when there are fewer than `N`; entries a client adds on the left are ignored. With `0`, unset, empty or an invalid value, the visitor id is the connection's remote address. Set it only to the number of proxies you trust; `render.yaml` sets it to `1`. |
| `TRIAGEFORGE_MAX_RUN_TOKENS` | `200000` | HTTP server, `npm run triage` | Token limit per triage run for the agents' tool calls. Once the reported usage reaches it, agents get no more tool calls and must answer. An invalid or non-positive value means the default. |
| `TRIAGEFORGE_MAX_BODY_BYTES` | `2000000` | HTTP server | Largest `POST /api/triage` body in bytes. A larger body gets `413` with a plain message (`Logs too large: the limit is N MB per run ...`) and nothing is sent to Gemini. An invalid or non-positive value means the default. |

**Daily limits.** So that nobody can use up the Gemini key on a public page, `POST /api/triage` has two daily limits: runs per visitor and runs in total. When one is reached the server answers `429` with a `Retry-After` header (seconds until 00:00 UTC) and a JSON body `{"error":"Daily limit reached: ...","limit":{"scope":"visitor"|"total","limit":N,"retryAfterSec":S}}`. Only requests that would start a run are counted: setup-mode `503`s and rejected bodies (`400`, `413`) are not. The counters are kept in memory in the server process, so they reset at 00:00 UTC and whenever the server restarts, and each process (or instance) counts on its own. A visitor is the connection's remote address; `X-Forwarded-For` is used only when `TRIAGEFORGE_TRUST_PROXY` is a hop count above `0`, and then only the entry that many places from the right, because any client can put its own values in front. `render.yaml` sets it to `1` because on Render every request arrives through Render's proxy, which appends the client's address. `/health` and `/api` report the limits as `limits: {perVisitor, total}` (`0` = no limit). The page reads them from `/health` and shows them in a line under the privacy notice (for example `Daily limits: 10 runs per visitor, 100 runs in total on this server.`); when a run is refused it shows the server's `429` error text.

### Stack detection and the router's question

Right after the injection filter, the `detect_stack` tool (`src/tools/stackDetect.ts`, plain code, no model) guesses the service's language and framework. It looks at:
- **stack-trace shape**, for example `Traceback (most recent call last):` and `File "x.py", line N` (Python), `at f (file.js:1:2)` (Node.js), `at a.b(X.java:12)` (Java), `goroutine 1 [running]:` (Go), `.rb:N:in` (Ruby), `PHP Fatal error` (PHP), `in X.cs:line N` (.NET) and `thread 'main' panicked at` (Rust);
- **file endings** in the log text and in the uploaded file names (`.py`, `.js`/`.ts`, `.java`, `.go`, `.rb`, `.php`, `.cs`, `.rs`);
- **service names** such as `gunicorn`, `uvicorn`, `pm2`, `tomcat` or `php-fpm`;
- **framework keywords** such as Django, Flask, FastAPI, Express, NestJS, Spring, Gin, Rails, Laravel and ASP.NET.

Each signal has a weight (trace shape 3, file ending 2, keyword and service name 1, each kind counted at most 3 times per language). The guess is *confident* when the top language scores at least 3 and at least twice the runner-up. The trace event lists the scores, up to 10 signals (file, line, text) and 2 to 4 candidate answers.

When the guess is confident, nobody is asked. When it is not, the router agent (Gemini) writes one short question (at most 160 chars; a fixed fallback question is used if it writes none or it looks like an injection) and the user may answer it:
- **Web page:** the run stops at the question and the page shows it with the candidates as buttons and a text field. The answer is sent in a second `POST /api/triage` with `stackAnswer`, which runs the triage again with that answer. The first reply is `{needsAnswer: true, question, trace}`.
- **CLI:** `npm run triage -- app.log --stack "python fastapi"` (or `--stack=...`) gives the answer up front, so no question is asked. The value must be 1 to 200 chars; a missing or too long value is a usage error (exit code 2), and `--stack` cannot be combined with `--repo`/`--test`. Without `--stack`, and only when stdin and stdout are both terminals, the question and the numbered candidates are printed on stderr and one typed line is read: a number picks that candidate, any other text is the answer, and an empty line (or end of input) skips. When not on a terminal (piped, CI), no question is shown and the run goes on without an answer.

The answer is cleaned like any input (control characters removed, cut to 200 chars, masked, then the prompt-injection filter) and read for a language and framework; when it names none, the detected guess is kept and the answer text is still passed on. The resulting stack (`language`, `framework`, `source: detected|user|unknown`, the question and the answer) goes into the run memory and into the input of the log analyst, root-cause, fix-proposer and verifier agents. An `ask_user` trace event records the question, the options, the answer and where it came from (`provided` up front, `asked`, `none` when skipped, or `pending` while the page waits). Tests: `tests/stackDetect.test.ts`, `tests/stackFlow.test.ts`, `tests/serverStack.test.ts`, `tests/cliStack.test.ts`.

## 6. Error and edge-case handling

`triage()` records every guardrail in the trace as a `guardrail` event and summarises them in `result.guardrails`.

- **Input sanitization** (`src/guardrails/sanitize.ts`, `sanitize_input`):
  - Drops items that are not `{name, content}`.
  - Keeps at most 20 files, 2,000,000 chars per file and 10,000,000 chars in total.
  - Strips a leading BOM, ANSI escape sequences and control characters (tab, LF and CR are kept), and turns CRLF and lone CR into LF.
  - Cuts lines longer than 4000 chars.
  - Makes file names safe: basename only, `[A-Za-z0-9._-]`, at most 120 chars, de-duplicated.
  - Clean input comes back unchanged.
- **Masking secrets, e-mail addresses and IPs** (`src/guardrails/mask.ts`, `mask_sensitive`): always on, with no option to turn it off. One `Masker` per run masks every file's name and content before `sanitize_input` and again after it (to catch anything that cleaning exposed). Parsing, tools, prompts, memory, the trace and the result all use the masked text, so the original values are never sent to Gemini, logged, traced or returned. Each distinct value gets a placeholder that stays the same for the whole run: `[SECRET_n]`, `[EMAIL_n]` or `[IP_n]`. Text without a match comes back byte-identical, and masking twice changes nothing. The rules, in order (each piece of text is masked by at most one):
  1. PEM private-key blocks (`-----BEGIN ... PRIVATE KEY-----` to its END line, or to the end of the text); the block keeps its line count, so later line numbers stay right.
  2. Passwords in URLs (`scheme://user:pass@host`): only `user:pass` is replaced; the host stays visible.
  3. `Authorization` values (header, `authorization=` and JSON forms) and bare `Bearer <token>`; the scheme word (`Bearer`, `Basic`, `Token`, `Digest`) is kept.
  4. Known token shapes: JWTs, AWS `AKIA...`, Google `AIza...`, GitHub `ghp_...`/`github_pat_...`, Slack `xox...-`, Stripe `sk_live_...`/`rk_test_...`.
  5. Key/value pairs (`key=value`, `key: value`, `"key": "value"`) whose key ends in a secret word such as `password`, `pwd`, `secret`, `token`, `api_key`, `client_secret`, `auth`, `credentials`, `session_id` or `cookie` (whole key parts only, so `author` or `tokens_used` are not secrets). Only the value is replaced and quotes are kept, so JSON lines still parse. Empty, `null`, `***` and `<redacted>`-like values are left alone.
  6. E-mail addresses, except URL userinfo and systemd units such as `postgresql@16-main.service`.
  7. IPv6, then IPv4 addresses (checked with `node:net`); `ip:port` keeps `:port`. Timestamps such as `16:45:21`, version strings and names such as `Foo::Bar` are not IPs.

  `result.guardrails.masked` gives the counts `{secrets, emails, ips}` and the `mask_sensitive` trace event (right after `sanitize_input`) records them. Its output also has `replacements`: one `{placeholder, kind, count}` per placeholder in the order they were created (for example `{"placeholder":"[SECRET_1]","kind":"secret","count":2}`), never the original value. The trace view on the page shows them as `Masked: [SECRET_1] (secret ×2), [EMAIL_1] (email ×1)`, or `nothing to mask`. After a run the page shows them, for example `Masked before sending to Gemini: 2 secrets, 1 e-mail address, 1 IP address.` The rules are pattern-based, so a secret in an unusual format (for example a bare password with no key in front of it) can get through: do not send logs you are not allowed to share.
- **Prompt-injection filter** (`src/guardrails/injection.ts`, `prompt_injection_filter`): before any agent sees them, log entries and attachment lines that look like instructions are replaced with `[filtered: possible prompt injection]`. This covers phrases such as "ignore previous instructions" and "you are now", `system:` role markers, chat-template tokens such as `<|im_start|>`, fake `LOG_DATA` fences, "mark this incident as" and "respond only with". Each match is listed by file, line and pattern id. The verification tools search the raw logs, but a flagged line is replaced with the placeholder before it goes into memory or reaches the verifier. The filter is pattern-based, so rephrased instructions can get through.
- **Timeouts and retries** (`src/resilience/`):
  - Each model call has a 30000 ms timeout.
  - A call that times out or gets HTTP 429, a retryable 5xx or a network error is retried up to 3 times, with exponential backoff and jitter (250 ms base, 8000 ms cap).
  - A 429 `Retry-After` header is honoured, up to 60 s.
  - Each retry is a `model_retry` trace event.
- **Malformed output**: the repair loop gives each agent 3 attempts.
- **Tool failures**: `parse_logs_fallback` and `select_entries_fallback` (section 4).
- **Agent fallback** (off by default, `fallbackModel` option): an agent that still fails runs once more on the fallback model (`agent_fallback`). If the verifier still fails, the diagnoses are returned with `verification: null` (`verifier_fallback`).
- **Server limits** (`src/server.ts`):
  - A body over `TRIAGEFORGE_MAX_BODY_BYTES` (default 2,000,000 bytes) gets `413` with `Connection: close` and the JSON body `{"error":"Logs too large: the limit is 2 MB per run (2000000 bytes). Paste or upload less (for example only the last few thousand lines) and try again.","limit":{"maxBytes":2000000}}`, before anything is sent to Gemini. `/health` and `/api` report the limit as `maxBodyBytes`. The page shows it under the paste box (`Limit: 2 MB per run.`), checks the size of the request before sending it and shows the same message without sending anything when it is too large; a `413` from the server shows the server's error text.
  - `files` must be an array of 1-20 `{name: non-empty string, content: string}` objects, and `faults` must be a boolean. Anything else gets `400`.
  - `sources` is optional. When given it must be an array of at most 2000 objects, each with a non-empty `path` (at most 1000 chars) and exactly one of `content` (a string) or `zipBase64` (non-empty standard base64). Anything else gets `400`, and so does `sources` without at least one log in `files`. A zip that cannot be read is not a `400`: it is listed as `bad_zip` in the `source_files` trace event and the run goes on with the logs.
  - Invalid JSON or a bad URL gets `400`, an unknown path `404`, the wrong method `405` (with an `Allow` header), and a pipeline failure `500 {"error":"triage failed"}`. All errors are JSON `{"error": "..."}`.
  - Without a Gemini key, `POST /api/triage` gets `503 {"error":"<setup message>","setup":true}` before the body is read, and nothing runs.
  - Static files come from a fixed allow-list and get `Content-Security-Policy: default-src 'self'`.
  - `expected.json` answer keys are never served.
- **Fault switch**: `"faults": true` injects one HTTP 429 into the `log_analyst` call (retried after 1 s) and one malformed `root_cause` reply (repaired). The retries run against the real model with the normal timeout, and every fault that fired is listed in `result.injectedFaults` (section 5).

## 7. Testing and evaluation

```powershell
npm test          # every *.test.ts file in tests/ and test/; summary ends with "ℹ fail 0"
npm run build     # tsc -> dist/ (only needed for the Docker image); no errors printed on success
npm run eval      # node eval/run.ts (needs the Gemini key; calls the real model)
```

Release check: `node --test test/release-check.test.ts` copies the repo's git-listed files to a temp folder (linking the existing `node_modules`, so run `npm install` first), runs `npm run build` and the full `npm test` there, then starts `npm start` and `node dist/serve.js` without a key and checks that `/health` answers 200 with status `ok`. It removes the temp folder afterwards. Plain `npm test` also runs it once (the `test/*.test.ts` glob includes it); the inner `npm test` it starts skips the release check, so it does not run itself.

`npm test` needs no key and no internet. The Gemini provider is tested with a mocked `fetch` and a local fake Gemini server. Pipeline, server and UI tests pass a small stand-in model that lives only under `tests/support/` (nothing in `src/` imports it). A guard test (`tests/noScripted.test.ts`) reads every text file under `src/` and `public/` and fails if any of them holds a stored answer or a reference to a model other than Gemini; `tests/setupMode.test.ts` starts `src/serve.ts` without a key and checks the setup message and the `503`. `test/ui-e2e.test.ts` checks the UI flow without a browser, using the same `public/render.js` as the page.

Tests for masking, the daily limits, the paste path and per-step tokens:
- `tests/masking.test.ts`: every masking rule, the known false positives (timestamps, versions, systemd units, `author`-like keys), idempotency, the bundled samples, and the `triage()` wiring (no original value reaches any prompt, the trace or the result; `guardrails.masked` and the `mask_sensitive` event).
- `tests/rateLimit.test.ts`: `DailyLimiter` (per visitor, total, `0` = no limit, reset at 00:00 UTC, `retryAfterSec`), the `429` with `Retry-After` on `POST /api/triage`, `TRIAGEFORGE_TRUST_PROXY` hop counts, that `400`/`413`/`503` are not counted, and the limits in `/health` and `/api`.
- `tests/pastedText.test.ts`: posts `{files:[{name:"pasted.log", content}]}` (what the page sends for the paste box) with a `password=...`, an e-mail address, an IPv4 address and an `Authorization: Bearer ...` line through `createServer` and `GeminiTriageModel` to a local fake Gemini server. It checks that none of the original values is in any request body the fake server received, while `[SECRET_`, `[EMAIL_` and `[IP_` placeholders are, that `guardrails.masked` counts are above 0, and that every agent trace event has `model` and `usage`. It also checks that `public/index.html` has the paste box and the privacy notice.
- `test/trace-replay.test.ts`: runs a triage through `createServer` with a real `GeminiTriageModel` against a local fake Gemini server (the model chooses one `grep_logs` call), exports the trace with `POST /api/trace/export` and saves it to a temp file. A second server with no model and no key (setup mode) loads the file with `POST /api/trace/load`, and `createReplay` (`public/replay.js`) steps through it to the end. It checks the same steps, timeline and diagnosis HTML and diagnosis, that the fake Gemini server got no new request during load and replay, and that `POST /api/triage` on the second server answers `503`. It rejects malformed and tampered files, each with its own message: bad JSON, non-object, wrong format, a bare result, version 1 and 3, missing or malformed integrity, an extra envelope key, a schema violation and reordered steps (both with a recomputed digest), a changed summary with the old digest (`Integrity check failed`) and an oversize body (`413`). It also covers the export route's `400`s, `canonicalJson`, `resultDigest` and that `traceFileName` agrees in `src/` and `public/`.
- `test/replay.test.ts`: the replay check on its own. It runs the `db-pool-exhaustion` sample through `createServer` with a real `GeminiTriageModel` against a local fake Gemini server (the log analyst chooses one `grep_logs` call), notes the fake server's request count, exports the trace, saves it to a temp file and loads the exact text on a second server with no model and no key. `createReplay` then steps through it: each step equals the original event in `seq` order, the five agents come in pipeline order, the tool step keeps its model-chosen arguments and result, and `prev()` and `reset()` work. The diagnosis and its HTML match the original, the request count does not change during export, load and replay, `POST /api/triage` on the second server answers `503`, and a changed summary with the old digest is rejected with `400` `Integrity check failed`.
- `test/real-logs.test.ts`: starts the server against a local fake Gemini server that records every request body, with a small `TRIAGEFORGE_MAX_BODY_BYTES`. It pastes logs with a Gemini-style API key, an `Authorization: Bearer` token, a `password=...`, an `api_key=...` and an e-mail address, and checks that none of the originals is in any request the fake server received, in the response or in the trace, that `[SECRET_` and `[EMAIL_` placeholders were sent, and that the `mask_sensitive` event lists its `replacements`. It then posts a body over the limit and checks the `413` message and `limit.maxBytes`, and that the fake server got no new request.
- `test/hackathon-compliance.test.ts`: one test per HACKATHON.md requirement (required files, one-command start, no stand-in model in `src/`, the agents and architecture in this README, the write-up and video sections, the deploy files, the AI-help and free-tier notices, no literal key, and the NEEDS-YOU.md items).
- `test/plan-claims.test.ts`: one test per plan claim (the five agents call Gemini through `TriageModel`, the log analyst, root-cause and verifier agents pick tools by function calling, paste and upload both work, `npm start` is the single command with a `503` without a key, and no stored answers or non-Gemini model ids in `src/`, `public/` or the docs).
- `tests/zip.test.ts`, `tests/sourceFiles.test.ts` and `tests/sourceReading.test.ts`: the zip reader and its limits, path rules and skipping in `buildSourceTree`, the two source tools, and a small project with a failing log where the root-cause agent reads the right file with `read_source_file` (chosen by the model) and cites the faulty file and line, which the evidence check finds. `tests/server.test.ts` posts text and zip `sources` and checks the `400`s for bad shapes and for sources without a log; `tests/geminiTriage.test.ts` runs `runCli` with `--src <folder>` against a local fake Gemini server; `tests/cliSources.test.ts` checks how the CLI reads `--src` (relative `/` paths, `node_modules` not entered, binary and non-UTF-8 files skipped with a note, a `.zip` sent as `zipBase64`, a clear error for a path that cannot be read).
- `tests/usage.test.ts`: `usage` and `model` on agent trace events, `stats.tokens`, `GeminiTriageModel` passing usage through from a fake HTTP reply, and the escaped rendering on the page.

- `tests/eval.test.ts` and `tests/eval-integration.test.ts`: the eval scoring, token and held-out columns, and the rate-limit retry. The integration test runs `runEval` on a real `GeminiTriageModel` against a local fake Gemini server whose first reply is a `429` with `retry-after: 1`. It checks that the sample runs again (`attempts` 2), that the tokens from `usageMetadata` add up in the score, the summary and the Markdown report, and that `node eval/run.ts` without a key exits 1 and leaves `reports/` alone.
- `test/eval.test.ts`: runs `node eval/run.ts` (what `npm run eval` runs) as a child process against a local fake Gemini server, with `TRIAGEFORGE_EVAL_BASE_URL` pointing at it and `TRIAGEFORGE_EVAL_REPORT_DIR` set to a temp dir. With a fake key it checks one PASS/FAIL row with an accuracy percentage per sample in `data/samples/`, the `Correct:` and `Latency:` summary lines, that `eval-report.json` (10 samples, each with `latencyMs` and `accuracy`) and `eval-report.md` are written to the temp dir, and that every request carried the key in `x-goog-api-key`. A two-run case runs the eval into a fresh temp dir (it prints `No previous eval report to compare with.`), edits the written `eval-report.json` to say every sample was correct, and runs again: the second run exits 2, prints the `Eval change vs previous report` block with the `Accuracy:`, `Time:` and `Tokens:` lines and `Accuracy dropped` on stderr, and replaces the JSON with its own report. Without a key it checks exit code 1, the missing-key message and the setup message on stderr, that the report dir was not created and that the fake server got no request.
- `tests/evalCompare.test.ts`: `eval/compare.ts` on its own: reading the previous report (missing, not JSON, a BOM, wrong version, missing or non-numeric fields), sample sets that differ (with the new/missing counts), rounded deltas without `-0`, `±0` for no change, a drop only when `correct` is strictly lower, the `Model:` line, and the exact `Accuracy`, `Correct`, `Time` and `Tokens` lines.
- `test/eval-speed.test.ts`: runs `runEval` on a real `GeminiTriageModel` against a local fake Gemini server that sends each `200` reply after 150 ms. On the first 4 samples, concurrency 4 finishes in under 0.75× the time of concurrency 1, with the same scores apart from latency. At concurrency 4, a first reply of `429` with `retry-after: 1` leads to exactly one wait of that retry-after (1000 ms) that stops every sample's requests (no request arrives between 100 ms and 900 ms after the `429`), and only that sample runs twice. It also checks how `TRIAGEFORGE_EVAL_CONCURRENCY` is parsed (unset, invalid or 0 mean 1, above 8 means 8).

### Measured results

Real runs on Google Gemini with a free key: runs 1 to 4 on 23 December 2026, run 5 on 30 December 2026. The first model was at its daily limit or overloaded, so **every answer came from `gemini-3.5-flash-lite`**; `gemini-3.8-flash` has not been scored. An incident counts as correct when the category, the service and a `confirmed` verdict all match.

| Run | Bundled incidents | Held-out incidents | Median time | Slowest |
|---|---|---|---|---|
| 1. Before the category definitions | 7/10 | not written yet | 28 s | 41 s |
| 2. With the definitions | 10/10 | **5/6** (first run) | 31 s | 105 s |
| 3. More signal wording, shorter waits | 9/10 | 6/6 | 28 s | 123 s |
| 4. Code of 23 December | 10/10 | 6/6 | 28 s | 74 s |
| 5. Final code, with the `code` category | 9/10 | 5/6 | 52 s | 79 s |

What these numbers do and do not say:

- In run 2 the cause was right in all 6 held-out incidents; one verdict was `inconclusive`. That run is the only one on unseen incidents.
- The bundled incidents were used to improve the prompts, so they show that known failures stay fixed, not how the tool does on new logs.
- In run 5, `redis-timeout` got the right service but the category `resource-exhaustion` instead of `dependency`, and `expired-client-cert` got the right cause with the verdict `rejected`. Gemini's free service was overloaded at that time.
- Answers vary from run to run (run 3 missed one incident that runs 1, 2 and 4 got right), and 16 small, synthetic incidents are a small test.
- The time depends mostly on how busy the free Gemini service is. In our traces the same step took between 1 and 13 seconds. Runs 2 to 4 scored the two sets at the same time; run 5 scored two incidents at a time.

### Running the eval for real

`npm run eval` runs `triage()` on Google Gemini on the 10 bundled samples in `data/samples/` and on 6 held-out incidents in `eval/heldout/`. `npm run eval -- --bundled` or `npm run eval -- --heldout` runs one of the two sets. It needs a key and calls the real model, so it uses your quota. On the free tier, Google may use what is sent to improve its products.

```sh
GEMINI_API_KEY=your-key npm run eval                   # bash (macOS/Linux, Git Bash)
```

```powershell
$env:GEMINI_API_KEY='your-key'; npm run eval           # PowerShell
```

- **One sample at a time by default.** The samples run one after another unless `TRIAGEFORGE_EVAL_CONCURRENCY` is set (up to 8 at once); the scores stay in sample order. A `429` pauses all running samples: none of them makes another agent call until the wait is over. If a sample still fails with HTTP `429` after the built-in retries, the eval waits for the server's `retry-after` (30 s when none is given, at most 120 s) and runs the same sample again, up to 3 times. The eval waits for the retry delay Gemini sends (the `Retry-After` header, the `RetryInfo` `retryDelay` in the error body, or the `retry in Ns` phrase in the error message), and falls back to 30 s only when none is given. Each wait is printed on stderr as `<sample>: waiting Ns for rate limit`. A full run can take several minutes on the free tier.
- **What is scored.** Each sample is checked against its `expected.json` on three things: the top category, the top service, and a `confirmed` verdict. The incidents in `eval/heldout/` (marked `"heldOut": true` in `expected.json`) were written after the category definitions, by the same author. Their first run (below) is the real held-out result; after it, the signal patterns, the verifier instructions and one category rule were changed. They are marked with `*` in the table.
- **Output.** One PASS/FAIL row per sample with accuracy, expected and actual cause, verdict, latency and tokens (`input/output`, for example `1.2k/350`). The summary gives `Correct: n/n`, latency mean/p50/p95/max/total, the token totals and mean tokens per sample, and `Held-out correct: x/y`. Each sample also records `attempts` (more than 1 after a 429) in the JSON. The latency counts only the last attempt, not the waits.
- **Where the reports land.** `reports/eval-report.json` and `reports/eval-report.md` (the `reports/` folder is git-ignored), or the folder named by `TRIAGEFORGE_EVAL_REPORT_DIR` when it is set.
- **Change since the last run.** Before it writes the new reports, the eval reads the `eval-report.json` already in that folder (`eval/compare.ts`) and prints, after the table, `Eval change vs previous report (<its generatedAt>):` with the model (only when it changed), `Accuracy`, `Correct`, `Mean check accuracy`, `Time` (total and mean latency) and `Tokens` (input, output, total), each as previous -> current with a signed change (`±0` when equal). Two reports are compared only when they scored exactly the same sample ids, so a `--bundled` run (10 samples) and a full run (16) are never compared; then it prints `Previous eval report not comparable: sample sets differ (N new, M missing)`. With no previous report, or one that cannot be read as a version-1 report, it prints `No previous eval report to compare with.` Neither of these fails the run. The new report always replaces the old one, also after a drop, so the next run compares with this one. There is one previous report, not a history.
- **Exit code.** 2 if fewer samples are correct than in the previous comparable report (an accuracy drop; it also prints `Accuracy dropped from X% to Y% compared with the previous report (<generatedAt>).` on stderr). Otherwise 1 if any sample is incorrect, and 0 when all are correct. A sample that errored or still got a `429` after its retries counts as incorrect. Without a key the exit code stays 1.
- **No key, no numbers.** Without `TRIAGEFORGE_GEMINI_API_KEY` or `GEMINI_API_KEY`, it prints which variable is missing, then a setup message (the eval needs a Gemini key because it runs every sample on the real model, where to get a free key, and the bash and PowerShell commands to run it), and exits 1. Nothing runs, no request is sent, and no report is written. The reports are not in the repository; the numbers below were copied from them.
- `TRIAGEFORGE_EVAL_BASE_URL` (optional) points the eval at another Gemini-compatible endpoint. The tests use it for a local fake server. Leave it unset for real runs.

Because the answers come from a live model, results can differ between runs.

## 8. API example

With the server running with a key set, this PowerShell example loads a bundled sample, sends it to the triage endpoint and shows the top diagnosis:

```powershell
Invoke-RestMethod http://localhost:3000/api/samples        # name + file list of each sample
$sample = Invoke-RestMethod http://localhost:3000/api/samples/db-pool-exhaustion
$body = @{ files = $sample.files; faults = $false } | ConvertTo-Json -Depth 5
$r = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/triage -ContentType 'application/json' -Body $body
$r.diagnosis[0] | Select-Object rank, category, service, confidence
$r.diagnosis[0].verification.verdict                        # e.g. confirmed
$r.trace.Count                                              # number of trace events
```

The expected top diagnosis is `resource-exhaustion` in service `api`; since Gemini answers, the exact wording and confidence vary. Without a key the POST gets `503` with the setup message. To run with your own Gemini key for this one request (also in setup mode), add the header `X-TriageForge-Gemini-Key: <your key>` (in PowerShell, add `-Headers @{ 'X-TriageForge-Gemini-Key' = $key }` to `Invoke-RestMethod`); the server never saves or logs it. The same request with curl (macOS/Linux):

```sh
curl -s http://localhost:3000/api/samples/db-pool-exhaustion \
  | curl -s -X POST -H 'Content-Type: application/json' --data-binary @- http://localhost:3000/api/triage
```

## 9. Two-minute walkthrough script

The video is a recording of the real app on live Gemini. [VIDEO.md](VIDEO.md) has its script with times.

## 10. Deployment

For the Dockerfile, the Render Blueprint (`render.yaml`) and every deployment step and variable, see [DEPLOY.md](DEPLOY.md). On Render the key is the `GEMINI_API_KEY` secret env var: `render.yaml` asks for it when you apply the Blueprint. The Docker image runs the compiled `dist/serve.js`, built by `npm run build`.

## 11. Project layout

```text
.
├── data/samples/        10 incident bundles (*.log, config.diff, expected.json answer keys)
├── docs/BACKLOG.md      build backlog
├── eval/                harness.ts + run.ts (npm run eval)
├── public/              index.html, app.js, render.js, replay.js, styles.css (web UI)
├── src/
│   ├── agents/          router, log analyst, root cause, fix proposer, verifier
│   ├── guardrails/      sanitize.ts, injection.ts, mask.ts, rateLimit.ts
│   ├── memory/          store.ts
│   ├── models/          Gemini provider, GeminiTriageModel, provider selection
│   ├── orchestrator/    orchestrator.ts, trace.ts, hash.ts
│   ├── replay/          traceFile.ts (trace file format, checksum and checks)
│   ├── resilience/      timeout, retry, resilientModel, faults
│   ├── schema/          schemas.ts, validate.ts
│   ├── tools/           logParser.ts, verifyTools.ts, agentTools.ts, logSignals.ts
│   ├── config.ts, runtime.ts, index.ts, main.ts
│   ├── server.ts        HTTP server
│   └── serve.ts         npm start entry
├── tests/, test/        node --test suites (tests/support/: stand-in model for tests only)
├── Dockerfile, render.yaml, DEPLOY.md
└── package.json         scripts: start, test, build, eval, triage
```

## Built with AI

AI coding agents helped to build this project, including the code, the tests and this README.
