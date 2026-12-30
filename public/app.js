// TriageForge UI: loads samples, gathers log files, runs a triage with
// POST /api/triage and renders the trace timeline and the ranked diagnosis.
// Server data is rendered through render.js, which escapes every value.
import { fixEditsOf, fixPatchOf, renderDiagnosis, renderRunTotals, renderTimeline, renderTokenTotals } from './render.js';
import { MAX_TRACE_BYTES, createReplay, describeStep, traceFileName } from './replay.js';

const $ = (id) => document.getElementById(id);

const els = {
  mode: $('mode-badge'),
  sampleSelect: $('sample-select'),
  loadSample: $('load-sample'),
  loadedSample: $('loaded-sample'),
  fileInput: $('file-input'),
  sourceInput: $('source-input'),
  modeLogsCode: $('mode-logs-code'),
  modeLogsOnly: $('mode-logs-only'),
  paste: $('paste-input'),
  faults: $('fault-toggle'),
  keyField: $('gemini-key-field'),
  keyInput: $('gemini-key-input'),
  run: $('run-button'),
  status: $('run-status'),
  error: $('error-message'),
  timeline: $('timeline'),
  timelineEmpty: $('timeline-empty'),
  traceCount: $('trace-count'),
  diagnosis: $('diagnosis'),
  diagnosisEmpty: $('diagnosis-empty'),
  resultMeta: $('result-meta'),
  runTotals: $('run-totals'),
  setupPanel: $('setup-panel'),
  setupText: $('setup-text'),
  faultNotice: $('fault-notice'),
  limitsInfo: $('limits-info'),
  maskInfo: $('mask-info'),
  sizeLimit: $('size-limit'),
  // replayable trace
  downloadTrace: $('download-trace'),
  traceFileInput: $('trace-file-input'),
  tracePasteInput: $('trace-paste-input'),
  tracePasteLoad: $('trace-paste-load'),
  traceLoadError: $('trace-load-error'),
  replayBanner: $('replay-banner'),
  replayControls: $('replay-controls'),
  replayPrev: $('replay-prev'),
  replayNext: $('replay-next'),
  replayAll: $('replay-all'),
  replayPosition: $('replay-position'),
  replayStepLabel: $('replay-step-label'),
  replayDiagnosisNote: $('replay-diagnosis-note'),
  // the router's stack question and the detected/answered stack
  stackQuestion: $('stack-question'),
  stackQuestionText: $('stack-question-text'),
  stackQuestionOptions: $('stack-question-options'),
  stackAnswerInput: $('stack-answer-input'),
  stackAnswerSubmit: $('stack-answer-submit'),
  stackInfo: $('stack-info'),
};

/** Longest stack answer the server accepts (after trimming). */
const STACK_ANSWER_MAX = 200;

/**
 * The run waiting for the visitor's stack answer: the same files, sources and faults, and the
 * visitor's own key (if any) kept in memory only for that single follow-up POST. null otherwise.
 * @type {{files: {name: string, content: string}[], sources: object[], faults: boolean, userKey: string} | null}
 */
let pendingRun = null;

/** @type {{name: string, files: {name: string, content: string}[]} | null} */
let loadedSample = null;
/**
 * Project files of the "Try a sample" bundle loaded last (sent in Logs + code mode when no
 * code file is picked), or null.
 * @type {{path: string, content: string}[] | null}
 */
let loadedSources = null;
let running = false;
/** True when the server has no Gemini key: triage is posted only with the visitor's own key. */
let setupMode = false;
/** Largest POST /api/triage body the server accepts (bytes), from /health; null until known. */
let maxBodyBytes = null;

// ---------- small DOM helpers ----------

function option(value, text) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = text;
  return node;
}

/** @param {'idle'|'running'|'done'|'error'} state */
function setStatus(state) {
  els.run.textContent = state === 'running' ? 'Five agents are working…' : 'Run triage';
  els.status.textContent = state;
  els.status.dataset.state = state;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
}

function clearError() {
  els.error.textContent = '';
  els.error.hidden = true;
}

async function readJsonError(response) {
  try {
    const body = await response.json();
    if (body && typeof body.error === 'string') return body.error;
  } catch {
    // fall through
  }
  return `request failed (HTTP ${response.status})`;
}

// ---------- mode badge, setup mode and samples ----------

/** No Gemini key on the server: show how to set one and disable the Run controls. */
function enterSetupMode(text) {
  setupMode = true;
  els.setupText.textContent = text;
  els.setupPanel.hidden = false;
  updateRunControls();
}

/** True when the visitor typed no Gemini key (the field holds only spaces or nothing). */
function keyEmpty() {
  return els.keyInput.value.trim() === '';
}

/**
 * Setup mode (no server key): Run and the faults toggle work only while the
 * visitor's own key field is non-empty. Live mode: always enabled when idle.
 */
function updateRunControls() {
  const blocked = setupMode && keyEmpty();
  els.run.disabled = running || blocked;
  els.faults.disabled = blocked;
}

function isCount(n) {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

/** "10 runs per visitor" or "no limit per visitor"; 0 means no limit. */
function limitPart(n, scope) {
  return n > 0 ? `${n} run${n === 1 ? '' : 's'} ${scope}` : `no limit ${scope}`;
}

/** Fills the limits line from /health limits {perVisitor, total} (0 = no limit). textContent only. */
function setLimitsInfo(limits) {
  if (!limits || !isCount(limits.perVisitor) || !isCount(limits.total)) {
    els.limitsInfo.textContent = '';
    return;
  }
  if (limits.perVisitor === 0 && limits.total === 0) {
    els.limitsInfo.textContent = 'Daily limits: none on this server.';
    return;
  }
  els.limitsInfo.textContent =
    `Daily limits: ${limitPart(limits.perVisitor, 'per visitor')}, ${limitPart(limits.total, 'in total on this server')}. Counters reset at 00:00 UTC.`;
}

function megabytes(bytes) {
  return Math.round(bytes / 100_000) / 10;
}

/** Same text as the server's tooLargeMessage (src/server.ts); mirrored here, not imported. */
function tooLargeMessage(maxBytes) {
  return `Logs too large: the limit is ${megabytes(maxBytes)} MB per run (${maxBytes} bytes). Paste or upload less (for example only the last few thousand lines) and try again.`;
}

/** Fills the size-limit hint from /health maxBodyBytes. textContent only. */
function setSizeLimit(n) {
  maxBodyBytes = typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
  els.sizeLimit.textContent = maxBodyBytes === null ? '' : `Limit: ${megabytes(maxBodyBytes)} MB per run.`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Shows how many secrets, e-mails and IPs were masked (result.guardrails.masked). textContent only. */
function setMaskInfo(guardrails) {
  const m = guardrails && guardrails.masked;
  if (!m || !isCount(m.secrets) || !isCount(m.emails) || !isCount(m.ips)) {
    els.maskInfo.textContent = '';
    els.maskInfo.hidden = true;
    return;
  }
  els.maskInfo.textContent =
    m.secrets + m.emails + m.ips === 0
      ? 'Masked before sending to Gemini: nothing was found to mask.'
      : `Masked before sending to Gemini: ${plural(m.secrets, 'secret', 'secrets')}, ` +
        `${plural(m.emails, 'e-mail address', 'e-mail addresses')}, ${plural(m.ips, 'IP address', 'IP addresses')}.`;
  els.maskInfo.hidden = false;
}

async function loadMode() {
  try {
    const res = await fetch('/health');
    const body = await res.json();
    setLimitsInfo(body ? body.limits : null);
    setSizeLimit(body ? body.maxBodyBytes : null);
    // The server accepts a visitor's own Gemini key for one run: show the field.
    els.keyField.hidden = !(body && body.userKey === true);
    const mode = body && (body.mode === 'live' || body.mode === 'setup') ? body.mode : 'unknown';
    els.mode.dataset.mode = mode;
    if (mode === 'live') {
      els.mode.textContent = typeof body.model === 'string' ? `live · ${body.model}` : 'live';
    } else if (mode === 'setup') {
      els.mode.textContent = 'setup needed';
      enterSetupMode(typeof body.setup === 'string' ? body.setup : 'A Gemini API key is needed. Set GEMINI_API_KEY and restart the server.');
    } else {
      els.mode.textContent = 'mode unknown';
    }
  } catch {
    els.mode.dataset.mode = 'unknown';
    els.mode.textContent = 'server unreachable';
  }
}

async function loadSampleList() {
  els.sampleSelect.replaceChildren();
  try {
    const res = await fetch('/api/samples');
    if (!res.ok) throw new Error(await readJsonError(res));
    const samples = await res.json();
    els.sampleSelect.append(option('', 'Choose a sample…'));
    for (const s of samples) els.sampleSelect.append(option(s.name, `${s.name} (${s.files.join(', ')})`));
  } catch {
    els.sampleSelect.append(option('', 'Samples unavailable'));
  }
}

async function onLoadSample() {
  clearError();
  const name = els.sampleSelect.value;
  if (!name) {
    showError('Choose a sample first.');
    return;
  }
  // The dropdown sample has logs only: forget any "Try a sample" project files.
  loadedSources = null;
  clearTrySample();
  try {
    const res = await fetch(`/api/samples/${encodeURIComponent(name)}`);
    if (!res.ok) throw new Error(await readJsonError(res));
    loadedSample = await res.json();
    els.loadedSample.textContent = `Loaded "${loadedSample.name}" (${loadedSample.files.map((f) => f.name).join(', ')})`;
  } catch (err) {
    loadedSample = null;
    els.loadedSample.textContent = '';
    showError(`Could not load sample: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- Try a sample (a bundled project and its failing log, in Logs + code mode) ----------

/** Clears the "Try a sample" status line, file list and data-loaded marker. */
function clearTrySample() {
  const status = $('try-sample-status');
  if (status) status.textContent = '';
  const list = $('try-sample-files');
  if (list) list.replaceChildren();
  const field = $('try-sample-field');
  if (field) field.removeAttribute('data-loaded');
}

/** One list item of the loaded bundle (textContent only, never HTML). */
function trySampleItem(kind, text) {
  const li = document.createElement('li');
  li.setAttribute('data-testid', 'try-sample-file');
  li.setAttribute('data-kind', kind);
  li.textContent = text;
  return li;
}

/**
 * Loads a bundled project and its failing log from GET /api/try-samples/:name and selects
 * Logs + code. Nothing is sent to the model until Run triage is pressed.
 */
async function onTrySample(name) {
  clearError();
  try {
    const res = await fetch(`/api/try-samples/${encodeURIComponent(name)}`);
    if (!res.ok) throw new Error(await readJsonError(res));
    const sample = await res.json();
    const files = Array.isArray(sample.files) ? sample.files : [];
    const sources = Array.isArray(sample.sources) ? sample.sources : [];
    loadedSample = { name: sample.name, files };
    loadedSources = sources;
    // The bundle replaces any picked files, so Run sends exactly the bundle.
    for (const input of [els.fileInput, els.sourceInput]) {
      try {
        if (input) input.value = '';
      } catch {
        // some browsers refuse to clear a file input; the bundle is still used when nothing is picked
      }
    }
    if (els.modeLogsCode) els.modeLogsCode.checked = true;
    if (els.modeLogsOnly) els.modeLogsOnly.checked = false;
    applySendMode();
    els.loadedSample.textContent = `Loaded "${sample.name}" (${files.map((f) => f.name).join(', ')})`;
    const title = typeof sample.title === 'string' && sample.title !== '' ? sample.title : String(sample.name);
    $('try-sample-status').textContent =
      `Loaded "${title}": ${plural(files.length, 'log file', 'log files')} and ${plural(sources.length, 'code file', 'code files')}. Press Run triage.`;
    $('try-sample-files').replaceChildren(
      ...files.map((f) => trySampleItem('log', f.name)),
      ...sources.map((s) => trySampleItem('code', s.path)),
    );
    $('try-sample-field').setAttribute('data-loaded', String(sample.name));
  } catch (err) {
    loadedSample = null;
    loadedSources = null;
    els.loadedSample.textContent = '';
    clearTrySample();
    showError(`Could not load sample: ${err instanceof Error ? err.message : String(err)}`);
  }
  updateRunControls();
}

/** Picking own log files replaces a loaded "Try a sample" bundle, so its code is not sent. */
function onPickLogs() {
  if (Array.from(els.fileInput.files ?? []).length === 0) return;
  const field = $('try-sample-field');
  if (field && field.getAttribute('data-loaded') !== null) {
    loadedSample = null;
    els.loadedSample.textContent = '';
  }
  loadedSources = null;
  clearTrySample();
  updateRunControls();
}

// ---------- gathering input ----------

/** File input first, else the loaded sample, else the paste box (as pasted.log). */
async function gatherFiles() {
  const picked = Array.from(els.fileInput.files ?? []);
  if (picked.length > 0) {
    return Promise.all(picked.map(async (f) => ({ name: f.name, content: await f.text() })));
  }
  if (loadedSample) return loadedSample.files.map((f) => ({ name: f.name, content: f.content }));
  const pasted = els.paste.value;
  if (pasted.trim() !== '') return [{ name: 'pasted.log', content: pasted }];
  return [];
}

/** Bytes to standard base64, in chunks so large zips do not overflow the call stack. */
function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(binary);
}

/** 'logs-only' when the Logs only radio is checked, else 'logs-code' (the default). Not stored. */
function sendMode() {
  return els.modeLogsOnly && els.modeLogsOnly.checked ? 'logs-only' : 'logs-code';
}

/** Disables the source upload in Logs only mode and mirrors the mode on #send-mode. */
function applySendMode() {
  const mode = sendMode();
  if (els.sourceInput) els.sourceInput.disabled = mode === 'logs-only';
  const fieldset = document.getElementById('send-mode');
  if (fieldset) fieldset.dataset.sendMode = mode;
}

/**
 * Source files from #source-input: a .zip is sent as zipBase64, any other file as text.
 * Without picked files, the project files of a loaded "Try a sample" bundle are used.
 * In Logs only mode no file is read at all and the list is empty.
 */
async function gatherSources() {
  if (sendMode() === 'logs-only') return [];
  const picked = Array.from((els.sourceInput && els.sourceInput.files) ?? []);
  if (picked.length === 0 && loadedSources) return loadedSources.map((s) => ({ path: s.path, content: s.content }));
  return Promise.all(
    picked.map(async (f) => {
      const path = f.webkitRelativePath || f.name;
      if (f.name.toLowerCase().endsWith('.zip')) {
        return { path, zipBase64: toBase64(new Uint8Array(await f.arrayBuffer())) };
      }
      return { path, content: await f.text() };
    }),
  );
}

// ---------- rendering ----------

function setTrace(trace) {
  const events = Array.isArray(trace) ? trace : [];
  els.timeline.innerHTML = renderTimeline(events);
  els.timeline.dataset.count = String(events.length);
  els.traceCount.textContent = events.length > 0 ? `(${events.length})` : '';
  els.timelineEmpty.hidden = events.length > 0;
}

function renderResult(result) {
  setTrace(result.trace);
  renderOutcome(result);
}

/** The first .zip picked in #source-input, or null. */
function uploadedZip() {
  const picked = Array.from((els.sourceInput && els.sourceInput.files) ?? []);
  return picked.find((f) => f.name.toLowerCase().endsWith('.zip')) ?? null;
}

/** Diagnosis, result meta and the mask and fault notices of a result (everything but the trace). */
function renderOutcome(result) {
  els.diagnosis.innerHTML = renderDiagnosis(result, { hasZip: uploadedZip() !== null });
  els.diagnosisEmpty.hidden = Array.isArray(result.diagnosis) && result.diagnosis.length > 0;
  const s = result.stats;
  const tokens = renderTokenTotals(s);
  els.resultMeta.textContent =
    `Model ${result.model} · ${s.files} files · ${s.entries} entries · ${s.errors} errors · ${Math.round(s.durationMs)} ms` +
    (tokens ? ` · ${tokens}` : '');
  if (els.runTotals) els.runTotals.innerHTML = renderRunTotals(s);
  setFaultNotice(result.injectedFaults);
  setMaskInfo(result.guardrails);
  setStackInfo(result.stack);
}

const STACK_SOURCE_LABELS = { detected: 'detected', user: 'your answer', unknown: 'unknown' };

/** "Stack: <language> / <framework> (detected | your answer | unknown)" from result.stack. textContent only. */
function setStackInfo(stack) {
  if (!els.stackInfo) return;
  if (!stack || typeof stack !== 'object') {
    els.stackInfo.textContent = 'Stack: unknown / unknown (unknown)';
    els.stackInfo.hidden = false;
    return;
  }
  const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v : 'unknown');
  const source = Object.hasOwn(STACK_SOURCE_LABELS, stack.source) ? STACK_SOURCE_LABELS[stack.source] : 'unknown';
  els.stackInfo.textContent = `Stack: ${text(stack.language)} / ${text(stack.framework)} (${source})`;
  els.stackInfo.hidden = false;
}

function clearStackInfo() {
  if (!els.stackInfo) return;
  els.stackInfo.textContent = '';
  els.stackInfo.hidden = true;
}

/** Shows the router's question: its text, one button per option and the free-text answer. textContent only. */
function showStackQuestion(question) {
  const q = question && typeof question === 'object' ? question : {};
  els.stackQuestionText.textContent =
    typeof q.text === 'string' && q.text !== '' ? q.text : 'Which language and framework does this service use?';
  els.stackQuestionOptions.replaceChildren();
  const options = Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim() !== '') : [];
  for (const o of options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.dataset.testid = 'stack-option';
    button.textContent = o;
    button.addEventListener('click', () => submitStackAnswer(o));
    els.stackQuestionOptions.append(button);
  }
  els.stackAnswerInput.value = '';
  els.stackQuestion.hidden = false;
  els.stackAnswerInput.focus();
}

function hideStackQuestion() {
  els.stackQuestion.hidden = true;
  els.stackQuestionText.textContent = '';
  els.stackQuestionOptions.replaceChildren();
  els.stackAnswerInput.value = '';
}

/** Forgets the waiting run (and the key it held) and hides the question. */
function dropPendingRun() {
  pendingRun = null;
  hideStackQuestion();
}

/** Lists each injected fault note (textContent only, never HTML). */
function setFaultNotice(faults) {
  const list = Array.isArray(faults) ? faults.filter((f) => f && typeof f.note === 'string') : [];
  els.faultNotice.replaceChildren();
  els.faultNotice.hidden = list.length === 0;
  if (list.length === 0) return;
  const title = document.createElement('p');
  title.textContent = 'Fault switch: these real model calls were made to fail once; the answer below still comes from the model.';
  const ul = document.createElement('ul');
  for (const f of list) {
    const li = document.createElement('li');
    li.textContent = f.note;
    ul.append(li);
  }
  els.faultNotice.append(title, ul);
}

function resetOutput() {
  setTrace([]);
  els.diagnosis.innerHTML = '';
  els.diagnosisEmpty.hidden = false;
  els.resultMeta.textContent = '';
  if (els.runTotals) els.runTotals.innerHTML = '';
  setFaultNotice([]);
  setMaskInfo(null);
  clearStackInfo();
}

// ---------- run ----------

async function onRun() {
  if (running || (setupMode && keyEmpty())) return;
  clearError();
  const files = await gatherFiles();
  if (files.length === 0) {
    setStatus('error');
    showError('Add logs first: upload files, load a sample or paste text.');
    return;
  }
  const sources = await gatherSources();
  dropPendingRun();
  // The visitor's own key lives only in this local variable, the request header and (while a
  // stack question waits) pendingRun; it is never stored, logged or written into the page.
  const userKey = els.keyField.hidden ? '' : els.keyInput.value.trim();
  await sendRun({ files, sources, faults: els.faults.checked, userKey }, null);
}

/** Body of POST /api/triage: always askStack:true; stackAnswer only on the follow-up. */
function triageBody(run, stackAnswer) {
  // sources is only sent in Logs + code mode and when the user added some, so runs without
  // sources are unchanged. The mode is read at send time, so a stack-answer follow-up sent
  // after switching to Logs only carries no sources either.
  /** @type {Record<string, unknown>} */
  const body = sendMode() === 'logs-code' && run.sources.length > 0 ? { files: run.files, sources: run.sources, faults: run.faults } : { files: run.files, faults: run.faults };
  body.askStack = true;
  if (stackAnswer !== null) body.stackAnswer = stackAnswer;
  return JSON.stringify(body);
}

/**
 * Sends one run. On a needsAnswer reply the run (and the visitor's key) waits in pendingRun for
 * the answer; any other outcome forgets it. The key field is cleared once a request was sent.
 */
async function sendRun(run, stackAnswer) {
  const body = triageBody(run, stackAnswer);
  if (maxBodyBytes !== null && new TextEncoder().encode(body).length > maxBodyBytes) {
    // Too large for the server: say so plainly and send nothing.
    dropPendingRun();
    setStatus('error');
    showError(tooLargeMessage(maxBodyBytes));
    return;
  }
  running = true;
  els.run.disabled = true;
  els.stackAnswerSubmit.disabled = true;
  leaveReplay();
  setLastResult(null);
  resetOutput();
  setStatus('running');
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json' };
  if (run.userKey !== '') headers['X-TriageForge-Gemini-Key'] = run.userKey;
  let sent = false;
  let waiting = false;
  try {
    const request = fetch('/api/triage', { method: 'POST', headers, body });
    sent = true;
    const response = await request;
    // A 503 (no key on the server), a 429 (daily limit reached) and a 413
    // (body too large) show the server's own error text, like any other error.
    if (!response.ok) throw new Error(await readJsonError(response));
    const result = await response.json();
    if (result && result.needsAnswer === true && stackAnswer === null) {
      // The router asks one question: show it and keep the run for the single follow-up POST.
      setTrace(result.trace);
      pendingRun = run;
      waiting = true;
      showStackQuestion(result.question);
      setStatus('waiting');
      return;
    }
    if (result && result.needsAnswer === true) throw new Error('the server asked again after the answer');
    renderResult(result);
    setLastResult(result);
    setStatus('done');
    // The page may be scrolled down to the Run button; the answer starts at the top.
    globalThis.scrollTo?.({ top: 0, behavior: 'smooth' });
  } catch (err) {
    setStatus('error');
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    // Clear the key field once the request was sent: the next run needs it typed again.
    if (sent) els.keyInput.value = '';
    // The key stays in memory only while the question waits; any other outcome forgets it.
    if (!waiting) dropPendingRun();
    els.stackAnswerSubmit.disabled = false;
    running = false;
    updateRunControls();
  }
}

// ---------- Fix it (POST /api/fix with the uploaded zip, download fixed.zip) ----------

/** Shows a plain-text message under a fix's button. */
function setFixMessage(button, text, isError) {
  const box = button.parentElement && button.parentElement.querySelector('[data-testid="fix-message"]');
  if (!box) return;
  box.textContent = text;
  box.classList.toggle('fix-error', Boolean(isError));
  box.hidden = text === '';
}

/** Error text of a POST /api/fix reply: the server's error plus each per-edit error (422). */
async function fixError(res) {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string') {
      const errors = Array.isArray(body.errors) ? body.errors.filter((e) => typeof e === 'string') : [];
      return errors.length > 0 ? `${body.error} ${errors.join(' ')}` : body.error;
    }
  } catch {
    // not JSON
  }
  return `the server answered ${res.status}`;
}

async function onFixIt(button) {
  if (!lastResult || button.disabled) return;
  const rank = Number(button.dataset.rank);
  const d = (Array.isArray(lastResult.diagnosis) ? lastResult.diagnosis : []).find((x) => x.rank === rank);
  const edits = fixEditsOf(d);
  const zip = uploadedZip();
  if (edits.length === 0) return;
  if (!zip) {
    setFixMessage(button, 'Upload the same project zip to apply this fix', true);
    return;
  }
  button.disabled = true;
  setFixMessage(button, 'Applying the edits…', false);
  try {
    const zipBase64 = toBase64(new Uint8Array(await zip.arrayBuffer()));
    const res = await fetch('/api/fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zipBase64, edits }),
    });
    if (!res.ok) {
      setFixMessage(button, `Could not apply the fix: ${await fixError(res)}`, true);
      return;
    }
    const blob = await res.blob();
    const changed = res.headers.get('X-Fix-Changed') || '';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'fixed.zip';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setFixMessage(button, changed ? `Downloaded fixed.zip (changed: ${changed}).` : 'Downloaded fixed.zip.', false);
  } catch (err) {
    setFixMessage(button, `Could not apply the fix: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    button.disabled = uploadedZip() === null;
  }
}

els.diagnosis.addEventListener('click', (event) => {
  const target = event.target;
  const button = target && typeof target.closest === 'function' ? target.closest('[data-testid="fix-it"]') : null;
  if (button) onFixIt(button);
});

// ---------- Download patch (fix.patch of the shown result, saved in the browser; no server call) ----------

function onDownloadPatch(button) {
  if (!lastResult) return;
  const rank = Number(button.dataset.rank);
  const d = (Array.isArray(lastResult.diagnosis) ? lastResult.diagnosis : []).find((x) => x.rank === rank);
  const patch = fixPatchOf(d);
  if (patch === '') return;
  const blob = new Blob([patch], { type: 'text/x-diff' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `triageforge-fix-${rank}.patch`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

els.diagnosis.addEventListener('click', (event) => {
  const target = event.target;
  const button = target && typeof target.closest === 'function' ? target.closest('[data-testid="download-patch"]') : null;
  if (button) onDownloadPatch(button);
});

// Picking or clearing a zip after a run updates the Fix it buttons of the shown diagnosis.
if (els.sourceInput) {
  els.sourceInput.addEventListener('change', () => {
    if (lastResult && (!replay || replay.done)) renderOutcome(lastResult);
  });
}

/** Re-POSTs the waiting run with the visitor's stack answer (a button's option or the typed text). */
async function submitStackAnswer(answer) {
  if (running || pendingRun === null) return;
  const text = String(answer ?? '').trim();
  if (text === '' || text.length > STACK_ANSWER_MAX) {
    showError(`Type an answer of 1 to ${STACK_ANSWER_MAX} characters, or pick one of the options.`);
    return;
  }
  clearError();
  const run = pendingRun;
  hideStackQuestion();
  await sendRun(run, text);
}

// ---------- replayable trace (download, load and step through a saved run) ----------

/** The result shown last (a live run or a loaded trace); the source of Download trace. */
let lastResult = null;
/** The replay of a loaded trace, or null when not replaying. */
let replay = null;

function setLastResult(result) {
  lastResult = result;
  els.downloadTrace.disabled = result === null;
}

/** Text of a trace API error response. */
async function traceError(res) {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string') return body.error;
  } catch {
    // not JSON
  }
  return `the server answered ${res.status}`;
}

/** The server builds the trace file (with its integrity digest); the page only saves it. */
async function onDownloadTrace() {
  if (!lastResult) return;
  let blob;
  try {
    const res = await fetch('/api/trace/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ result: lastResult }),
    });
    if (!res.ok) {
      showTraceError(`Could not download trace: ${await traceError(res)}`);
      return;
    }
    blob = await res.blob();
  } catch (err) {
    showTraceError(`Could not download trace: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  clearTraceError();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = traceFileName(lastResult);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Trace errors (download or load) go only to #trace-load-error, never to the run error box. */
function showTraceError(message) {
  els.traceLoadError.textContent = message;
  els.traceLoadError.hidden = false;
}

function clearTraceError() {
  els.traceLoadError.textContent = '';
  els.traceLoadError.hidden = true;
}

/**
 * Sends trace text (a file or a paste, unchanged) to POST /api/trace/load and
 * starts the replay when the server accepts it. The server checks the schema
 * and the integrity digest; it never calls the model, so this works in setup mode too.
 */
async function loadTraceText(text) {
  if (running) {
    showTraceError('Wait for the current run to finish before loading a trace.');
    return;
  }
  try {
    const res = await fetch('/api/trace/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok || !parsed || parsed.ok !== true) {
      const error = parsed && typeof parsed.error === 'string' ? parsed.error : `the server answered ${res.status}`;
      showTraceError(`Could not load trace: ${error}`);
      return;
    }
    clearTraceError();
    dropPendingRun();
    enterReplay(parsed.result);
  } catch (err) {
    showTraceError(`Could not load trace: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Upload: loads the chosen .json file. */
async function onTraceFile() {
  const input = els.traceFileInput;
  const file = input.files && input.files[0];
  try {
    if (!file) return;
    if (file.size > MAX_TRACE_BYTES) {
      showTraceError(`Could not load trace: the trace file is too large (over ${MAX_TRACE_BYTES / (1024 * 1024)} MB).`);
      return;
    }
    await loadTraceText(await file.text());
  } catch (err) {
    showTraceError(`Could not load trace: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    input.value = '';
  }
}

/** Paste: loads the trace JSON pasted into the textarea. */
async function onTracePaste() {
  const text = els.tracePasteInput.value;
  if (text.trim() === '') {
    showTraceError('Could not load trace: paste the trace file JSON first.');
    return;
  }
  await loadTraceText(text);
}

function enterReplay(result) {
  replay = createReplay(result);
  setLastResult(result);
  els.replayBanner.textContent =
    `Replay of run ${result.runId} from a saved trace: recorded output of an earlier real Gemini run. No model is called.`;
  els.replayBanner.hidden = false;
  els.replayControls.hidden = false;
  renderReplay();
}

/** Leaves replay mode (a live run starts); the caller clears the output. */
function leaveReplay() {
  if (!replay) return;
  replay = null;
  els.replayBanner.hidden = true;
  els.replayBanner.textContent = '';
  els.replayControls.hidden = true;
  els.replayDiagnosisNote.hidden = true;
}

/** Timeline up to the current step; the diagnosis and notices only once the last step is shown. */
function renderReplay() {
  if (!replay) return;
  const visible = replay.visible();
  els.timeline.innerHTML = renderTimeline(visible);
  els.timeline.dataset.count = String(visible.length);
  els.traceCount.textContent = `(${replay.total})`;
  els.timelineEmpty.hidden = true;
  const current = replay.current();
  const currentItem = current ? els.timeline.lastElementChild : null;
  if (currentItem) {
    currentItem.classList.add('trace-current');
    if (typeof currentItem.scrollIntoView === 'function') currentItem.scrollIntoView({ block: 'nearest' });
  }
  els.replayPosition.textContent = `Step ${replay.index} of ${replay.total}`;
  els.replayStepLabel.textContent = current ? describeStep(current) : 'Start of the saved run. Press Next step to show the first step.';
  els.replayPrev.disabled = replay.index === 0;
  els.replayNext.disabled = replay.done;
  els.replayAll.disabled = replay.done;
  if (replay.done) {
    renderOutcome(lastResult);
    els.replayDiagnosisNote.hidden = true;
  } else {
    els.diagnosis.innerHTML = '';
    els.diagnosisEmpty.hidden = true;
    els.resultMeta.textContent = '';
    if (els.runTotals) els.runTotals.innerHTML = '';
    setFaultNotice([]);
    setMaskInfo(null);
    clearStackInfo();
    els.replayDiagnosisNote.hidden = false;
  }
}

function replayStep(move) {
  if (!replay) return;
  move(replay);
  renderReplay();
}

els.downloadTrace.addEventListener('click', onDownloadTrace);
els.traceFileInput.addEventListener('change', onTraceFile);
els.tracePasteLoad.addEventListener('click', onTracePaste);
els.replayPrev.addEventListener('click', () => replayStep((r) => r.prev()));
els.replayNext.addEventListener('click', () => replayStep((r) => r.next()));
els.replayAll.addEventListener('click', () => replayStep((r) => r.toEnd()));

// ---------- start ----------

els.loadSample.addEventListener('click', onLoadSample);
// The buttons only load inputs; every answer still comes from the real Gemini model after Run triage.
for (const id of ['try-sample-node-ts', 'try-sample-python']) {
  const b = $(id);
  if (b) b.addEventListener('click', () => onTrySample(b.dataset.trySample || id.slice('try-sample-'.length)));
}
els.fileInput.addEventListener('change', onPickLogs);
els.run.addEventListener('click', onRun);
els.stackAnswerSubmit.addEventListener('click', () => submitStackAnswer(els.stackAnswerInput.value));
els.stackAnswerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitStackAnswer(els.stackAnswerInput.value);
  }
});
els.keyInput.addEventListener('input', updateRunControls);
for (const radio of [els.modeLogsCode, els.modeLogsOnly]) {
  if (radio) radio.addEventListener('change', applySendMode);
}
applySendMode();
setStatus('idle');
setTrace([]);
loadMode();
loadSampleList();
