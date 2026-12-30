// Replayable trace for the TriageForge UI: step through the recorded events of a run.
// Building and checking trace files happens on the server (src/replay/traceFile.ts,
// POST /api/trace/export and /api/trace/load). Pure: no DOM, no fetch and no timers,
// so the same module runs in the browser and in Node tests. A replay only shows
// recorded output; no model is called.

export const MAX_TRACE_BYTES = 10 * 1024 * 1024;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** triageforge-trace-<safe runId>.json, or triageforge-trace-run.json when nothing safe is left. */
export function traceFileName(result) {
  const raw = result && typeof result.runId === 'string' ? result.runId : '';
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '');
  return `triageforge-trace-${safe || 'run'}.json`;
}

/** Plain-text label of one trace event (shown with textContent). */
export function describeStep(event) {
  if (!isObject(event)) return '';
  const name = String(event.name ?? '');
  const inp = isObject(event.input) ? event.input : null;
  const out = isObject(event.output) ? event.output : null;
  if (event.kind === 'agent') {
    const verb = event.status === 'ok' ? 'answered' : `ended with ${event.status}`;
    const model = typeof event.model === 'string' && event.model !== '' ? ` (${event.model})` : '';
    return `${name} agent ${verb}${model}`;
  }
  if (event.kind === 'tool') {
    if (inp && inp.chosenBy === 'model' && typeof inp.agent === 'string') {
      const call = typeof inp.call === 'number' ? ` (call ${inp.call})` : '';
      return `${inp.agent} chose tool ${name}${call}`;
    }
    return `tool ${name} returned ${event.status}`;
  }
  if (event.kind === 'guardrail') {
    const agent = out && typeof out.agent === 'string' ? ` (${out.agent})` : '';
    return `guardrail ${name}${agent}`;
  }
  return `${event.kind} ${name}`;
}

/** Steps over result.trace sorted by seq. index 0 shows nothing; index total shows every event. */
export function createReplay(result) {
  const events = (result && Array.isArray(result.trace) ? result.trace.slice() : []).sort((a, b) => a.seq - b.seq);
  const total = events.length;
  let index = 0;
  const current = () => (index > 0 ? events[index - 1] : null);
  return {
    get total() {
      return total;
    },
    get index() {
      return index;
    },
    get done() {
      return index === total;
    },
    current,
    visible() {
      return events.slice(0, index);
    },
    next() {
      if (index >= total) return null;
      index += 1;
      return current();
    },
    prev() {
      if (index === 0) return null;
      index -= 1;
      return current();
    },
    reset() {
      index = 0;
    },
    toEnd() {
      index = total;
    },
  };
}
