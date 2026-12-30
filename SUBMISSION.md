# TriageForge

## Name

TriageForge

## Tagline

Paste your logs. Five Gemini agents call log tools, check each other's work and give you a ranked, verified diagnosis with a trace you can replay.

## What it does

TriageForge is an incident triage tool for small dev teams and students who run services. You upload log files, paste logs, or load one of the 10 bundled incidents in `data/samples/`. Then you press **Run triage**.

A pipeline of five agents works on the logs over a shared run memory:

1. **Router** picks the relevant files and the likely failure categories.
2. **Log analyst** groups log entries into findings and a timeline.
3. **Root cause** ranks hypotheses (category, service, confidence, evidence lines).
4. **Fix proposer** proposes one fix per hypothesis (title, steps, risk).
5. **Verifier** reads the tool checks back from memory and gives each hypothesis a verdict: `confirmed`, `rejected` or `inconclusive`. Rejected hypotheses move to the end.

The log analyst, root-cause and verifier agents can call three tools themselves through Gemini function calling: `grep_logs`, `correlate_timeline` and `check_config_diff`. The model chooses the tool and its arguments.

You can also add source files or a `.zip` of your project next to the logs (on the page, or `npm run triage -- app.log --src <folder|file|.zip>`). The root-cause agent then gets two more tools, `list_source_files` and `read_source_file`, and can cite the faulty source file and line as evidence; the evidence check looks that line up in the file. Limits: 300 files, 200,000 characters per file, 3,000,000 in total, zips up to 2000 entries and 20 MB unpacked; on the page and the API the whole request must also fit in the 2 MB body limit (the CLI has no body limit). Binary files and folders such as `node_modules` are skipped; an unreadable zip is listed as skipped and the run goes on with the logs. Source files are sent to Google Gemini like the logs, and on the free tier Google may use them to improve its products.

The result is a **Ranked diagnosis** (evidence, fix, verdict) and an **Agent trace** that lists every guardrail, tool call and agent attempt in order, with the model, tokens and time of each agent step.

Every agent answer comes from Google Gemini. The default model is `gemini-3.8-flash`; when it is at its limit (429), overloaded (503) or too slow, `gemini-3.5-flash-lite` answers instead. The free tier allows only a few requests a day on the first model (20 when we tested in December 2026), so on a free key most answers come from `gemini-3.5-flash-lite`. The trace names the model of every step. Every agent answer is a live Gemini call. Without a Gemini key the app runs in setup mode: the page says what is missing, Run is disabled, and `POST /api/triage` answers `503`.

## How we built it

- **Stack:** Node 24 runs the TypeScript files directly (type stripping), so `npm start` needs no build. There are no runtime dependencies; `typescript` and `@types/node` are dev tools only. The server is plain `node:http` (`src/server.ts`). The UI is plain HTML, CSS and ES modules (`public/index.html`, `public/app.js`, `public/render.js`).
- **Model:** `GeminiProvider` (`src/models/gemini.ts`) calls the Gemini REST `generateContent` API with `fetch`. The key is sent only in the `x-goog-api-key` header. `GeminiTriageModel` (`src/models/geminiTriageModel.ts`) is what the agents call. `selectProvider` (`src/models/select.ts`) chooses live mode or setup mode. `src/models/retryAfter.ts` reads the server's `Retry-After` delay.
- **Orchestrator:** `triage()` in `src/orchestrator/orchestrator.ts` runs the steps in order: `sanitize_input`, `mask_sensitive`, `parse_logs`, `prompt_injection_filter`, router, `select_entries`, log analyst, root cause, then the fix proposer at the same time as the verification tools and the verifier.
- **Agents:** `src/agents/router.ts`, `logAnalyst.ts`, `rootCause.ts`, `fixProposer.ts`, `verifier.ts`. The shared runner `src/agents/base.ts` holds the tool loop, JSON parsing, schema validation and the repair loop.
- **Tools:** `src/tools/agentTools.ts` declares the function-calling tools and the per-run `ToolBudget`. `src/tools/verifyTools.ts` holds `grepLogs`, `correlateTimeline`, `checkConfigDiff` and `checkEvidence`. `src/tools/logParser.ts` parses JSON, ISO, syslog and nginx logs.
- **State:** `MemoryStore` (`src/memory/store.ts`) keeps a versioned write log (`tool:*`, `agent:*`, `verify:*`). It is returned in `result.memory`.
- **Trace:** `src/orchestrator/trace.ts` records one event per step. The UI replays it.
- **Guardrails:** `src/guardrails/sanitize.ts`, `mask.ts`, `injection.ts`, `rateLimit.ts`.
- **Resilience:** `src/resilience/timeout.ts`, `retry.ts`, `resilientModel.ts`, `faults.ts`.

## Challenges we ran into

- **Valid JSON every time.** Each agent must answer with JSON that matches its schema (`src/schema/schemas.ts`). If it does not, the agent is called again with the validation errors. An agent gets 3 attempts.
- **Rate limits.** Our first runs on a free key used up the first model's daily limit within a few incidents, sometimes in the middle of an agent's tool calls. Now the request goes to `gemini-3.5-flash-lite`, tool calls made so far are retold as text, and the limited model is left alone until it can answer again. If both are limited, the retry waits for the `Retry-After` delay (at most 60 s). Other retries use exponential backoff with jitter (up to 3 retries).
- **Keeping tool use bounded.** Each agent may make at most 6 tool calls per run, and the run has a token limit (default 200000, `TRIAGEFORGE_MAX_RUN_TOKENS`). Tool results over 8000 characters are trimmed. Bad tool arguments return `{error}` to the model instead of crashing.
- **Not leaking secrets.** Secrets, e-mail addresses and IP addresses are masked before anything is sent to Gemini. The masking is pattern-based, so it can miss things.
- **A visitor's own Gemini key.** The page has an optional key field. The key goes only in the `X-TriageForge-Gemini-Key` header of that one run, and the server key is not used for it. It is never saved, logged or put in the result or trace. This also works in setup mode, and the daily limits still apply. `test/user-key.test.ts` checks this against a local fake Gemini server.
- **Triage of your own failing tests.** `npm run triage -- --repo <path> --test "<cmd>"` runs your test command only on your own machine (without the Gemini key in its environment, at most 300 s). When tests fail it sends only the masked test output and the source files the output points at (as short attachments and as full source files the root-cause agent can read) to the five Gemini agents, and prints the ranked diagnosis; when all tests pass it sends nothing. When the fix proposer's fixes carry code edits, it then tries up to 3 of them, best rank first, each on a copy of the repo next to it: it applies the edits, runs the tests again in that copy, and keeps the copy as `<repo>-fixed` only when they pass (`Fixed: ...`); otherwise it removes the copy and reports `Not fixed: ...`. The user's repo is never written to. Passing tests do not prove the fix is right, so the copy should be reviewed.
- **Unknown language or framework.** The `detect_stack` tool guesses the stack from stack-trace shape, file endings, service names and framework keywords, with no model call. A clear Python traceback is not questioned. When the guess is not confident, the router asks one short question: the page shows it with candidate buttons, and the CLI prints it with numbered options on a terminal (or takes `--stack "python fastapi"` up front; piped runs are not asked). The cleaned, masked and filtered answer goes to the later agents and into an `ask_user` trace event (README section 5).
- **Prompt injection in logs.** Log lines that look like instructions are replaced with `[filtered: possible prompt injection]` before any agent sees them.
- **Proving every answer comes from the model.** Stand-in models live only under `tests/`. A guard test (`tests/noScripted.test.ts`) fails if `src/` or `public/` holds a stored answer.

## Accomplishments

- A real multi-agent pipeline where the model chooses its own tool calls, and every call shows up in the trace with the agent and call number.
- A verifier that checks each hypothesis against tool results stored in memory, not against the agents' own claims.
- A fault switch (**Inject faults**) that, when switched on (`faults: true` in `POST /api/triage`), injects two one-time simulated faults (an HTTP 429 on the log analyst's call and a malformed reply on the root-cause call) to exercise retry and repair; every other call goes to Gemini. The page shows which faults fired, and the answer still comes from Gemini.
- Tests that need no key and no internet: they use a mocked `fetch` and a local fake Gemini server.
- Measured on real Gemini (all answers from `gemini-3.5-flash-lite`): the final code got 14 of 16 incidents fully right on 30 December 2026 (9 of 10 bundled, 5 of 6 held-out), and named the right service in all 16. Scores vary between runs: 23 December's code had one run with 16 of 16. The median time per incident was 28 to 52 seconds, depending on how busy the free Gemini service was. `README.md` section 7 has every run, including the weaker ones, and the limits of this test.

## What we learned

- Schema validation plus a repair loop makes model output usable in a pipeline.
- Function calling needs hard limits (calls and tokens), or an agent can keep calling tools.
- A step-by-step trace makes it much easier to see why an agent reached its answer.
- Masking and injection filtering must run before the first model call, not after.

## What's next

Future work, not built yet:

- Streaming the trace to the page while the run is in progress.
- More log formats and more bundled incidents.
- Saving past runs so a team can compare incidents.

## Built with

TypeScript, Node.js 24, node:http, Google Gemini API, Gemini function calling, HTML, CSS, JavaScript (ES modules), Docker, Render

## Try it / how to test

You need Node.js 24 or newer and a Gemini API key (free at https://aistudio.google.com/apikey).

```sh
npm install                          # dev tools only
export GEMINI_API_KEY=<your key>     # PowerShell: $env:GEMINI_API_KEY = '<your key>'
npm start                            # open http://localhost:3000
npm run triage -- data/samples/db-pool-exhaustion/api.log data/samples/db-pool-exhaustion/db.log
npm test                             # no key and no internet needed
npm run eval                         # needs the key; runs the bundled samples and the held-out incidents on Gemini
```

On the page: choose a sample in **Bundled sample**, click **Load**, then **Run triage**. To let the root-cause agent read your code, also pick source files or a `.zip` under **Upload code**. Without a key, `npm start` opens in setup mode and shows how to set the key.

## Links

- Live app: https://triageforge.onrender.com (free hosting: after a quiet spell the first load can take about a minute)
- Walkthrough video: `<add your walkthrough link>`
- Source code: https://github.com/25f3004292/triageforge

## Data and privacy note

The logs you run, and any source files you add, are sent to Google Gemini. Before sending, TriageForge masks secrets, e-mail addresses and IP addresses in both. The masking is pattern-based and can miss things. On Gemini's free tier, Google may use what is sent to improve its products. Do not send logs you are not allowed to share. The page shows this notice next to the inputs.

The page starts in "Logs + code" mode, which sends the source files you add to Gemini; "Logs only" sends no source files. `test/ui-send-mode.test.ts` checks this by running the real `public/app.js` on a fake DOM, not in a real browser.

## AI assistance

AI coding agents (Claude, coordinated by Cobble) helped build this project, including the code, the tests, the documentation and the walkthrough video. The video's voice is AI-generated (Gemini text-to-speech).

## Requirements checklist

AI agents (Claude, coordinated by Cobble) helped build this project.

Each row names a requirement from `HACKATHON.md`, where the repo meets it, and what only you can do. The live URL, the video link and the repository link go in "Links".

### The idea
| Requirement | Where it is met | Only you can do |
|---|---|---|
| A multi-agent incident triage tool for small dev teams and students running services | `src/orchestrator/orchestrator.ts`, the five agents in `src/agents/router.ts`, `src/agents/logAnalyst.ts`, `src/agents/rootCause.ts`, `src/agents/fixProposer.ts`, `src/agents/verifier.ts`; README.md section 3 (`README.md`) | - |
| Paste or upload logs | `public/index.html`, `public/app.js`, `src/server.ts`; bundled incidents in `data/samples/` | - |
| The agents run tools | `src/tools/agentTools.ts` (`grep_logs`, `correlate_timeline`, `check_config_diff` through Gemini function calling), `src/tools/verifyTools.ts`; README.md section 5 (`README.md`) | - |
| The agents keep state | `src/memory/store.ts` (MemoryStore, returned in `result.memory`) | - |
| A ranked diagnosis with a replayable trace | `src/orchestrator/trace.ts`, `src/replay/traceFile.ts`, `public/render.js`, `public/replay.js`; checked by `test/trace-replay.test.ts` and `test/replay.test.ts` | - |
| Every agent answer comes from the real Google Gemini API; a Gemini key is required | `src/models/gemini.ts`, `src/models/geminiTriageModel.ts`, `src/models/select.ts` (setup mode without a key); checked by `tests/noScripted.test.ts` and `tests/setupMode.test.ts` | Get a Gemini API key and set it (see `NEEDS-YOU.md`) |

### Must use
| Requirement | Where it is met | Only you can do |
|---|---|---|
| Nothing named. | Nothing to meet. The project uses the Google Gemini API (`src/models/gemini.ts`). | - |

### Rules, as read from the hackathon's page
| Requirement | Where it is met | Only you can do |
|---|---|---|
| Publish a complete submission on Devpost before December 31, 2026. | The Devpost text is this file (`SUBMISSION.md`), sections "Name" to "AI assistance". | Sign in to Devpost, paste these sections, fill in the live URL, video link and repository link in "Links", and submit before 31 Dec 2026 23:30 IST. |
| Deploy a working AI agent or multi-agent system to a live or inspectable environment; not slides, mockups or basic prompt wrappers. | The working system is in `src/agents/` and `src/orchestrator/`; deploy files are `Dockerfile` and `render.yaml`, with steps in `DEPLOY.md` sections 2 to 4. It also runs locally with `npm start`. | Create a Render account, apply `render.yaml` as a Blueprint with your `GEMINI_API_KEY` secret, check `/health`, and put the live (deployed) URL in "Links" here and at the top of `README.md`. |
| Provide clean, modular source code or architecture documentation showing how models, tools, APIs and state/memory are wired. | README.md sections 3 (Architecture, Module map), 4 (Design) and 5 (Model and tool integrations) in `README.md`; code split into `src/models/`, `src/tools/`, `src/memory/`, `src/agents/`, `src/orchestrator/`. | Create a public GitHub repository, push this code (no key in any file) and put its URL in "Links". |
| Include a focused technical walkthrough video showing end-to-end execution, inputs, tools and real workflow. | The script is `VIDEO.md` ("Must show", "Script"), also README.md section 9 (`README.md`). | Upload the video (for example unlisted on YouTube) and put the video link in "Links". |
| Include a concise write-up covering system design, model/tool integrations, error and edge-case handling, and how to test or run. | This file (`SUBMISSION.md`) and `README.md` sections 4 (Design), 5 (Model and tool integrations), 6 (Error and edge-case handling), 1 (Quick start) and 7 (Testing and evaluation). | - |

### Only the user can get these
| Requirement | Where it is met | Only you can do |
|---|---|---|
| Devpost account to submit (free) | `NEEDS-YOU.md` (Devpost line), text ready in `SUBMISSION.md` | Create the Devpost account, then submit the entry before 31 Dec 2026 23:30 IST. |
| GitHub account for a public repository (free) | `NEEDS-YOU.md` (GitHub line) | Create the account and a public repository, push the code, and add the repository link to "Links". |
| Free-tier hosting account for the live version, e.g. Render or Fly.io (free tier; check current limits) | `render.yaml`, `Dockerfile`, `DEPLOY.md`, `NEEDS-YOU.md` (Render line) | Create the Render account, deploy the Blueprint, and add the live URL to "Links". |
| Google Gemini API key (required; free at https://aistudio.google.com/apikey). Set it as GEMINI_API_KEY (or TRIAGEFORGE_GEMINI_API_KEY) locally and as the GEMINI_API_KEY secret env var on Render. | `src/config.ts` reads the key from the environment and `src/models/select.ts` picks live or setup mode; `render.yaml` asks for `GEMINI_API_KEY` (sync: false); `NEEDS-YOU.md` (Gemini key line) | Create the key and set it in your shell and in Render's secret settings. Never commit it. |
| Screen recorder to capture the walkthrough video (free, e.g. OBS or Xbox Game Bar) | `VIDEO.md`, `NEEDS-YOU.md` (video line) | Upload the walkthrough video. |
