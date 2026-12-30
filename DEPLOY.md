# Deploying TriageForge

TriageForge runs as a small Node 24 HTTP server (built-in `node:http`, no runtime dependencies). The process entry is `dist/serve.js` (built from `src/serve.ts`). **A Google Gemini API key is required**: set `TRIAGEFORGE_GEMINI_API_KEY` or `GEMINI_API_KEY` (free key at https://aistudio.google.com/apikey). With a key the server runs in **live mode** and every agent calls Google Gemini (`/health` reports `"mode":"live"` and the Gemini model id). Without a key it starts in **setup mode**: the page opens and explains that a key is needed and how to set it, `/health` reports `"mode":"setup"`, and `POST /api/triage` answers `503` and runs nothing. On Gemini's free tier, Google may use the data you send to improve its products, so do not send secrets.

On the page you add logs by uploading files (**Upload log files**), pasting text into **Or paste logs** (sent as `pasted.log`) or loading a bundled sample; Run uses uploaded files first, then the loaded sample, then pasted text. Secrets, e-mail addresses and IP addresses are masked before anything is sent to Gemini. The trace of a run lists every step, including each tool call an agent's model chose (for example `log_analyst chose tool grep_logs (call 1)`). **Download trace** saves the run through `POST /api/trace/export` as `triageforge-trace-<runId>.json`; **Load trace (.json)** or **Load pasted trace** sends it back to `POST /api/trace/load` and the page replays it step by step (**Previous**, **Next step**, **Show all**). Export, load and replay never call Gemini and work in setup mode too.

```mermaid
flowchart TD
  B["Browser"] --> HOST{"Render (Blueprint) or Docker / npm locally"}
  HOST --> SERVE["node dist/serve.js (src/serve.ts)"]
  SERVE --> SEL{"selectProvider (src/models/select.ts)"}
  SEL -->|"TRIAGEFORGE_GEMINI_API_KEY or GEMINI_API_KEY set"| LIVE["Live mode: GeminiProvider"]
  LIVE --> M1["TRIAGEFORGE_MODEL (default gemini-3.8-flash)"]
  M1 -->|"limit, overload or timeout"| M2["Second choice: gemini-3.5-flash-lite"]
  SEL -->|"no key"| SETUP["Setup mode: the page shows the setup message"]
  SETUP --> E503["POST /api/triage answers 503 with setup: true"]
```

Endpoints:

| Method | Path | What it does |
| --- | --- | --- |
| GET, HEAD | `/health` | `200` with `{"status":"ok","mode":"live","model":"gemini-3.8-flash","uptimeSec":<number>}`; without a key `{"status":"ok","mode":"setup","model":null,"setup":"<setup message>","uptimeSec":<number>}` (HEAD: no body) |
| GET | `/` | `200` with the web UI (without a key it shows the setup panel and disables Run) |
| GET | `/api` | `200` with the service name, mode, model and endpoint list (plus `setup` without a key) |
| GET | `/api/samples`, `/api/samples/:name` | The bundled sample bundles (never `expected.json`); these work in setup mode too |
| POST | `/api/triage` | Body `{"files":[{"name":"app.log","content":"..."}],"faults":false}` (1-20 files, max 2 MB). Returns `200` with the TriageResult JSON (`version`, `runId`, `model`, `files`, ranked `diagnosis` with a `fix` and a verifier `verification` per item, replayable `trace`, `stats`, `memory`, `injectedFaults`). Without a key: `503 {"error":"<setup message>","setup":true}` |
| POST | `/api/trace/export` | Body `{"result":<TriageResult>}` (max 10 MB). Returns `200` with the trace file JSON (`format` `"triageforge-trace"`, `version` `2`, `exportedAt`, `integrity` `{"algorithm":"sha256","digest":"<hex>"}`, `result`) and `Content-Disposition: attachment; filename="triageforge-trace-<runId>.json"`. A result that does not match the TriageResult schema gets `400 {"error":"..."}`; over 10 MB gets `413 {"ok":false,"error":"..."}`. Works without a key and never calls the model |
| POST | `/api/trace/load` | Body: the trace file text unchanged (upload or paste, max 10 MB). The server checks the format, version, envelope, TriageResult schema, integrity digest and step order, then returns `200 {"ok":true,"exportedAt":"...","result":<TriageResult>}` for the page to replay. A broken or changed file gets `400 {"ok":false,"error":"<reason>"}` (`413` over 10 MB). Works without a key, never calls the model and does not count against the daily run limits |

Errors are JSON `{"error":"..."}`: `400` invalid body or URL, `413` body too large, `404` unknown path, `405` wrong method (with an `Allow` header), `500` triage failure, `503` no Gemini key (setup mode).

`"faults": true` turns on the fault switch: one injected HTTP 429 on the log analyst's Gemini call (retried after 1 s) and one malformed root-cause reply (repaired). Both retries go to the real model, and the faults that fired are listed in `injectedFaults`.

## Environment variables

Used by the HTTP server:

| Variable | Default | Who sets it | Meaning |
| --- | --- | --- | --- |
| `PORT` | `3000` | You locally; Render injects it automatically | Port to listen on. Must be an integer from `0` to `65535` (`0` = any free port); anything else falls back to `3000`. |
| `HOST` | `0.0.0.0` | Set in the Dockerfile; optional locally | Interface to bind (surrounding spaces are trimmed; empty means `0.0.0.0`). Keep `0.0.0.0` in containers. |
| `NODE_ENV` | `production` in the Docker image (unset locally) | Set in the Dockerfile | Standard Node environment flag. The app does not change behaviour based on it. |
| `TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY` | `10` | `render.yaml` sets `10`; optional locally | Runs of `POST /api/triage` per visitor per UTC day (`0` = no limit; empty, invalid or negative = default). Above it the server answers `429` with `Retry-After`. |
| `TRIAGEFORGE_RUNS_PER_DAY` | `100` | `render.yaml` sets `100`; optional locally | Runs of `POST /api/triage` per UTC day for the whole server (`0` = no limit; empty, invalid or negative = default). |
| `TRIAGEFORGE_TRUST_PROXY` | unset (`0`) | `render.yaml` sets `1`; leave unset locally | Number of proxies in front of the app (integer `0`-`10`; `true` means `1`). With `N` > 0 the visitor id is the `X-Forwarded-For` entry `N` places from the right, or the leftmost entry when there are fewer, so entries a client adds on the left are ignored. Render's proxy appends the client address, so `1` is right there. With `0` (or unset/invalid) the connection's remote address is used. |

The daily counters live in memory in the server process: they reset at 00:00 UTC and on every restart or redeploy, and each instance counts on its own.

Model settings (used by the HTTP server, `npm run triage` and `npm run eval`):

| Variable | Default | Effect |
| --- | --- | --- |
| `TRIAGEFORGE_GEMINI_API_KEY` / `GEMINI_API_KEY` | unset (**required**) | Google Gemini key (free at https://aistudio.google.com/apikey); the first one set wins. Set means live mode; unset means setup mode (`POST /api/triage` returns `503`). It is sent only in the `x-goog-api-key` header and never logged. On Render, `render.yaml` asks for `GEMINI_API_KEY` when you apply the Blueprint; you can also set it later in the service's Environment tab. |
| `TRIAGEFORGE_MODEL` | `gemini-3.8-flash` | Optional Gemini model id. The second choice is always `gemini-3.5-flash-lite`. It answers when the first model is at its limit (429), overloaded (503) or too slow. `render.yaml` sets `gemini-3.5-flash-lite` for the live service, because the free tier allows only a few requests a day on the default model. Change it under the service's **Environment** tab if your key has more quota. |
| `TRIAGEFORGE_LLM_TIMEOUT_MS` | `60000` | Timeout of one Gemini request (the server's per-call timeout is 5 s longer). |
| `TRIAGEFORGE_MAX_RUN_TOKENS` | `200000` | Token limit per triage run for the agents' tool loops; once reached, agents get no more tool calls (each agent also has at most 6 tool calls per run). |

The key is the only secret. Set it in your shell or the host's secret settings, never in a file in the repository, and never commit a `.env` file.

## Model and tool-calling limits

- **Model**: `TRIAGEFORGE_MODEL` (default `gemini-3.8-flash`). When the first model is at its limit (429), overloaded (503) or too slow, the call goes to the fixed second choice `gemini-3.5-flash-lite`.
- **Tool calls**: each agent may make at most 6 model-chosen tool calls per run.
- **Token limit**: `TRIAGEFORGE_MAX_RUN_TOKENS` (default `200000`) caps the tokens of one triage run's tool loops; once it is reached, agents get no more tool calls.
- **Timeout**: `TRIAGEFORGE_LLM_TIMEOUT_MS` (default `60000`) is the timeout of one Gemini request.
- **No key**: `POST /api/triage` answers `503` with `{"error":"<setup message>","setup":true}` and runs nothing.

## 1. Run locally with npm (no Docker)

Requires Node 24 or newer.

1. Install dependencies (dev-only: TypeScript and `@types/node`):

   ```bash
   npm install
   ```

   This also updates `package-lock.json` if it is out of sync with `package.json`; commit the updated lockfile.

2. Build TypeScript to `dist/`:

   ```bash
   npm run build
   ```

3. Set the key and start the server (`npm start` runs `node src/serve.ts`; `node dist/serve.js` runs the build from step 2):

   ```bash
   GEMINI_API_KEY=your-key npm start
   ```

   PowerShell: `$env:GEMINI_API_KEY='your-key'; npm start`.

   It logs `TriageForge listening on http://0.0.0.0:3000 (live mode, Gemini model gemini-3.8-flash, second choice: gemini-3.5-flash-lite; daily limits: 10 per visitor, 100 in total)`. Without a key it logs `TriageForge listening on http://0.0.0.0:3000 (setup mode: no TRIAGEFORGE_GEMINI_API_KEY / GEMINI_API_KEY set; daily limits: 10 per visitor, 100 in total; visitors can enter their own Gemini key on the page)` and the setup message; the page then shows a setup panel with how to set the key, the Run controls stay disabled until a visitor types their own Gemini key, and triage requests without one get `503`. To use another port or interface, set `PORT` / `HOST` first, e.g. `PORT=8080 npm start` in bash or `$env:PORT=8080; npm start` in PowerShell.

4. In another terminal, check health:

   ```bash
   curl http://localhost:3000/health
   ```

   Expected (the `uptimeSec` value varies):

   ```json
   {"status":"ok","mode":"live","model":"gemini-3.8-flash","uptimeSec":3}
   ```

   On Render, `model` is `gemini-3.5-flash-lite`, because `render.yaml` sets `TRIAGEFORGE_MODEL` to it.

   Without a key, `mode` is `"setup"`, `model` is `null` and a `setup` field holds the instructions.

   PowerShell equivalent:

   ```powershell
   Invoke-RestMethod http://localhost:3000/health
   ```

5. Send a sample triage request built from `data/samples/disk-full/*.log`.

   curl / bash (requires `jq`):

   ```bash
   jq -n \
     --rawfile app data/samples/disk-full/app.log \
     --rawfile db data/samples/disk-full/db.log \
     '{files: [{name: "app.log", content: $app}, {name: "db.log", content: $db}]}' \
     | curl -s -X POST http://localhost:3000/api/triage \
         -H 'Content-Type: application/json' --data-binary @-
   ```

   PowerShell:

   ```powershell
   $files = Get-ChildItem data/samples/disk-full/*.log | ForEach-Object {
     @{ name = $_.Name; content = (Get-Content $_.FullName -Raw) }
   }
   $body = @{ files = @($files) } | ConvertTo-Json -Depth 5
   $result = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/triage -ContentType 'application/json' -Body $body
   $result.diagnosis | Select-Object rank, category, service, confidence, summary
   ```

   The response is a TriageResult; `diagnosis[0]` is the top-ranked root cause, as answered by Gemini. Without a key the response is `503` with the setup message.

6. Stop the server with `Ctrl+C` (it shuts down cleanly on SIGINT/SIGTERM).

Run the tests with `npm test` (no key or network needed: the tests use a local fake Gemini server and a stand-in model under `tests/support/`).

## 2. Run locally with Docker

Requires Docker.

1. Build the image from the repository root:

   ```bash
   docker build -t triageforge .
   ```

   The build stage runs `npm install` and `npm run build`; the runtime stage holds only `package.json` and `dist/` and runs `node dist/serve.js` as the `node` user.

2. Run the container:

   ```bash
   docker run --rm -p 3000:3000 -e GEMINI_API_KEY triageforge
   ```

   `-e GEMINI_API_KEY` passes the key from your shell into the container without writing it on the command line (set it first: `export GEMINI_API_KEY=your-key`, or `$env:GEMINI_API_KEY='your-key'` in PowerShell). It logs `TriageForge listening on http://0.0.0.0:3000 (live mode, Gemini model gemini-3.8-flash, ...)`. Without the key the container starts in setup mode (the health check still passes; triage requests get `503`).

3. Check health and send a sample request with the commands from section 1, steps 4 and 5.

4. Stop the container with `Ctrl+C`.

The image also has a Docker `HEALTHCHECK` that calls `/health` every 30 seconds; `docker ps` shows the container as `healthy` once it passes.

## 3. Deploy to Render (free tier) with the Blueprint

`render.yaml` defines one Docker web service named `triageforge` on the free plan, with health check path `/health` and auto-deploy turned off. It holds no secrets: it declares `GEMINI_API_KEY` with `sync: false`, so Render asks you for the value and stores it as a secret. It also sets `TRIAGEFORGE_TRUST_PROXY=1`, `TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY=10` and `TRIAGEFORGE_RUNS_PER_DAY=100` (see the table above).

1. Get a free Gemini API key at https://aistudio.google.com/apikey.
2. Push this repository to GitHub (your own account).
3. Sign in to https://dashboard.render.com (create a free account if needed).
4. Click **New** > **Blueprint**.
5. Connect GitHub if asked, then select this repository.
6. Render reads `render.yaml` and shows the `triageforge` service and asks for `GEMINI_API_KEY`. Paste your key and click **Apply**.
7. Wait for the Docker build and deploy to finish; Render marks the service live once `/health` returns `200`.

Because `autoDeploy` is `false`, later pushes do not redeploy automatically: use **Manual Deploy** > **Deploy latest commit** on the service page.

If you skipped the key, the service still deploys but runs in setup mode (the page shows how to set the key and `POST /api/triage` returns `503`). Add `GEMINI_API_KEY` under the service's **Environment** tab and redeploy. Render injects `PORT`, and `HOST`/`NODE_ENV` come from the Dockerfile.

## 4. Verify the live service

1. Open `https://<name>.onrender.com/health` (the exact URL is shown on the service page; `<name>` is usually `triageforge` plus a suffix if taken), or run `curl https://<name>.onrender.com/health`. You should see the JSON from section 1, step 4 with `"mode":"live"`; `"mode":"setup"` means the key is missing.
2. Use the same URL with the POST examples from section 1, step 5 (replace `http://localhost:3000`).

Free-tier notes:

- Free web services spin down after a period without traffic (about 15 minutes).
- The next request after a spin-down triggers a cold start, which can take up to about a minute; retry if the first request times out.

## Troubleshooting

- **`npm start` fails with `Cannot find module .../dist/serve.js`**: run `npm run build` first.
- **`docker build` fails at the `npm install` step**: `package-lock.json` must be present (the build copies it). The build uses `npm install`, so a lockfile that is out of sync with `package.json` still builds; to keep builds reproducible, run `npm install` locally and commit the updated lockfile.
- **Port already in use**: map another host port, e.g. `docker run --rm -p 8080:3000 triageforge`, then use `http://localhost:8080`. Without Docker, set `PORT`.
- **`curl` cannot connect to the container**: make sure you passed `-p 3000:3000` and did not set `HOST=127.0.0.1` inside the container.
- **`413` response**: the request body exceeds 2 MB; send fewer or smaller log files.
- **`503` response with `"setup":true`**: no Gemini key is set. Set `GEMINI_API_KEY` (or `TRIAGEFORGE_GEMINI_API_KEY`) and restart the server or redeploy.
- **`400` response**: the body must be JSON `{"files":[...]}` with 1-20 items, each with a non-empty string `name` and a string `content`.
- **Render health check fails**: check the service logs for the `TriageForge listening on ...` line and confirm the service uses the Dockerfile (runtime `docker`).
- **First request on Render is slow**: that is the free-tier cold start described above.

---

AI agents helped build this project, including this deployment setup.
