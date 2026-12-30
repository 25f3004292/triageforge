# TriageForge: walkthrough video

A screen recording of the real app answering on live Gemini (`gemini-3.5-flash-lite`), recorded on 30 December 2026. A script moves the pointer, the picture zooms in, and the waits for Gemini are cut. The app's answers are shown as they came. The voice is AI-generated (Gemini text-to-speech), reading the script below.

## Must show (hackathon video rule)

| Rule | Where in the video |
| --- | --- |
| End-to-end execution | 0:09-0:52: load, **Run triage**, diagnosis, evidence, patch |
| Inputs | 0:09-0:14: one log file and four source files |
| Tools | 0:52-1:03: the root-cause agent's own `read_source_file` call |
| Real workflow | 0:30-0:39 the verifier's verdict, 1:03-1:16 injected failures and retries on the real model |

## Script

| Time | What is on screen | What is said |
| --- | --- | --- |
| 0:00-0:09 | The page, with the live Gemini badge | So... your service just went down. And all you've got is a wall of logs. I built TriageForge for exactly that moment. |
| 0:09-0:14 | **Try a sample: Node/TypeScript** loads one log and four code files | Here's a small checkout service, with a crash in its log. I'm giving it the log, plus the code. |
| 0:14-0:18 | Click **Run triage** | I hit run, and five Gemini agents get to work. |
| 0:18-0:30 | Slide: the five agents, their tools and guardrails | One picks the files, one reads the logs, one hunts for the cause, one writes a fix... and the last one's job is to doubt the others. This run took about twenty seconds, so I've cut the wait. |
| 0:30-0:39 | **Ranked diagnosis**: category `code`, service `checkout`, verdict `confirmed` | And here's the answer. It's a bug in the code. Checkout crashes when it gets a product it doesn't know. The verifier checked that, and confirmed it. |
| 0:39-0:49 | The evidence: `app.log:5` and `src/cart.ts:15` | But you don't have to take its word for it. Here's the log line, and here's the exact line of code. Cart dot T S, line fifteen. |
| 0:49-0:52 | The patch and **Download patch** | And it wrote the fix too, as a patch you can download. |
| 0:52-1:03 | **Agent trace**: `read_source_file (root_cause · call 1)` with its input open (`chosenBy: "model"`) | This is the part I like most. Every single step is here. The root cause agent decided for itself which file to open, and you can see what it asked for, what it got back, and how long it took. |
| 1:03-1:13 | Tick **Inject faults**, run again | Now, what if Gemini has a bad day? This switch breaks two calls on purpose. One hits a rate limit, and one comes back as garbage. |
| 1:13-1:16 | The trace of that run: the 429 and the malformed reply, both retried | The agents just try again. And you still get your answer. |
| 1:16-1:29 | Slide: how a run works | Under the hood, it's plain Node, with no runtime dependencies. It masks the secrets and emails it spots before the model sees anything, and it filters out instructions hidden in the logs. |
| 1:29-1:40 | Slide: the measured results | So, does it work? On sixteen made-up incidents, it got fourteen completely right, and it named the right service every time. It's not perfect, and I've listed the misses too. |
| 1:40-1:46 | Title card | That's TriageForge. Give it your worst log, and see what it finds. |
