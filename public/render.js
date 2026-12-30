// Pure render helpers for the TriageForge UI: turn a TriageResult into HTML strings.
// No DOM access, so the same module runs in the browser and in Node tests.
// Every value from the server (log text, names, errors) goes through escapeHtml.

/** Escapes text for use in HTML element content and double-quoted attributes. */
export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** output.agent of a trace event (set on guardrail events such as model_retry), or null. */
function agentOf(event) {
  const out = event && event.output;
  if (out && typeof out === 'object' && !Array.isArray(out) && typeof out.agent === 'string') return out.agent;
  return null;
}

/** ' (<agent> · call n)' for a tool call the model chose (input.chosenBy === 'model'), else ''. Escaped. */
function modelChoiceLabel(event) {
  if (!event || event.kind !== 'tool') return '';
  const inp = event.input;
  if (!inp || typeof inp !== 'object' || Array.isArray(inp) || inp.chosenBy !== 'model') return '';
  const parts = [];
  if (typeof inp.agent === 'string' && inp.agent) parts.push(escapeHtml(inp.agent));
  if (typeof inp.call === 'number') parts.push(`call ${escapeHtml(inp.call)}`);
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

function jsonDetails(label, value) {
  return (
    `<details class="trace-json"><summary>${escapeHtml(label)}</summary>` +
    `<pre>${escapeHtml(JSON.stringify(value, null, 2))}</pre></details>`
  );
}

function isCount(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

/** "1,234 in / 56 out tokens" for a {input, output} or {inputTokens, outputTokens} pair. */
export function formatTokens(input, output) {
  const fmt = (n) => Math.round(n).toLocaleString('en-US');
  return `${fmt(input)} in / ${fmt(output)} out tokens`;
}

function modelSpan(e) {
  if (e.kind !== 'agent' || typeof e.model !== 'string' || e.model === '') return '';
  return `<span class="trace-model" data-testid="trace-model">${escapeHtml(e.model)}</span>`;
}

function tokensSpan(e) {
  const u = e.usage;
  if (e.kind !== 'agent' || !u || !isCount(u.inputTokens) || !isCount(u.outputTokens)) return '';
  return `<span class="trace-tokens" data-testid="trace-tokens">${escapeHtml(formatTokens(u.inputTokens, u.outputTokens))}</span>`;
}

/** Token totals of a result's stats, e.g. "1,234 in / 56 out tokens", or '' when the run has none. */
export function renderTokenTotals(stats) {
  const t = stats && stats.tokens;
  if (!t || !isCount(t.input) || !isCount(t.output)) return '';
  return formatTokens(t.input, t.output);
}

/**
 * Run totals for the diagnosis header: whole-run latency and, when known, the token totals.
 * '<p class="run-totals" data-testid="run-totals">Total: <span data-testid="run-latency">N ms</span> · <span data-testid="run-tokens">…</span></p>',
 * or '' when stats is missing.
 */
export function renderRunTotals(stats) {
  if (!stats || typeof stats !== 'object') return '';
  const ms = isCount(stats.durationMs) ? Math.round(stats.durationMs) : 0;
  const tokens = renderTokenTotals(stats);
  return (
    '<p class="run-totals" data-testid="run-totals">Total: ' +
    `<span data-testid="run-latency">${escapeHtml(ms.toLocaleString('en-US'))} ms</span>` +
    (tokens ? ` · <span data-testid="run-tokens">${escapeHtml(tokens)}</span>` : '') +
    '</p>'
  );
}

const MASK_KINDS =new Set(['secret', 'email', 'ip']);

/**
 * "Masked: [SECRET_1] (secret ×2), [EMAIL_1] (email ×1)" or "nothing to mask", from the
 * output.replacements of a mask_sensitive event. Plain text (only placeholders, kinds and counts).
 */
export function formatMaskReplacements(output) {
  const list = output && Array.isArray(output.replacements) ? output.replacements : [];
  const parts = list
    .filter(
      (r) =>
        r && typeof r.placeholder === 'string' && /^\[(SECRET|EMAIL|IP)_\d+\]$/.test(r.placeholder) &&
        MASK_KINDS.has(r.kind) && isCount(r.count) && r.count > 0,
    )
    .map((r) => `${r.placeholder} (${r.kind} ×${r.count})`);
  return parts.length > 0 ? `Masked: ${parts.join(', ')}` : 'nothing to mask';
}

function maskLine(e) {
  if (e.kind !== 'guardrail' || e.name !== 'mask_sensitive') return '';
  return `<p class="trace-mask" data-testid="trace-mask">${escapeHtml(formatMaskReplacements(e.output))}</p>`;
}

function renderTraceEvent(e) {
  const agent = agentOf(e);
  const status = escapeHtml(e.status);
  const kind = escapeHtml(e.kind);
  const attrs =
    `data-testid="trace-event" data-kind="${kind}" data-name="${escapeHtml(e.name)}" data-status="${status}"` +
    (agent !== null ? ` data-agent="${escapeHtml(agent)}"` : '') +
    ` data-seq="${escapeHtml(e.seq)}"`;
  const duration = typeof e.durationMs === 'number' ? Math.round(e.durationMs) : 0;
  let html =
    `<li ${attrs} class="trace-event status-${status}">` +
    '<div class="trace-head">' +
    `<span class="trace-seq">#${escapeHtml(e.seq)}</span>` +
    `<span class="trace-kind kind-${kind}">${kind}</span>` +
    `<span class="trace-name">${escapeHtml(e.name)}${agent !== null ? ` (${escapeHtml(agent)})` : ''}${modelChoiceLabel(e)}</span>` +
    `<span class="badge status-badge status-${status}" data-testid="trace-status">${status}</span>` +
    modelSpan(e) +
    tokensSpan(e) +
    `<span class="trace-duration" data-testid="trace-latency">${duration} ms</span>` +
    '</div>';
  if (e.error) html += `<p class="trace-error">${escapeHtml(e.error)}</p>`;
  html += maskLine(e);
  if (e.input !== null && e.input !== undefined) html += jsonDetails('input', e.input);
  if (e.output !== null && e.output !== undefined) html += jsonDetails('output', e.output);
  return html + '</li>';
}

/** One <li data-testid="trace-event"> per trace event, in order. */
export function renderTimeline(trace) {
  return (Array.isArray(trace) ? trace : []).map(renderTraceEvent).join('');
}

function renderDiagnosisItem(d, opts) {
  const verdict = d.verification ? d.verification.verdict : 'none';
  const reasons = d.verification && Array.isArray(d.verification.reasons) ? d.verification.reasons : [];
  const evidence = Array.isArray(d.evidence) ? d.evidence : [];
  const confidence = typeof d.confidence === 'number' ? d.confidence : 0;
  let html =
    `<div data-testid="diagnosis-item" data-rank="${escapeHtml(d.rank)}" data-category="${escapeHtml(d.category)}" ` +
    `data-service="${escapeHtml(d.service)}" data-verdict="${escapeHtml(verdict)}" class="diagnosis-card">` +
    '<div class="card-head">' +
    `<span class="rank">#${escapeHtml(d.rank)}</span>` +
    `<span class="badge category">${escapeHtml(d.category)}</span>` +
    `<span class="service">${escapeHtml(d.service)}</span>` +
    (d.verification
      ? `<span class="badge verdict verdict-${escapeHtml(verdict)}" data-testid="verdict">${escapeHtml(verdict)}</span>`
      : '') +
    '</div>' +
    `<p class="summary">${escapeHtml(d.summary)}</p>` +
    '<div class="confidence">' +
    `<span class="confidence-label">Confidence ${Math.round(confidence * 100)}%</span>` +
    `<meter min="0" max="1" value="${escapeHtml(confidence)}" aria-label="confidence"></meter>` +
    '</div>';
  if (reasons.length > 0) {
    html +=
      '<div class="card-section"><h4>Verifier</h4><ul class="reasons">' +
      reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('') +
      '</ul></div>';
  }
  if (evidence.length > 0) {
    html +=
      '<div class="card-section"><h4>Evidence</h4><ul class="evidence">' +
      evidence
        .map(
          (ev) =>
            `<li><span class="evidence-loc">${escapeHtml(ev.file)}:${escapeHtml(ev.line)}</span>` +
            `<code class="evidence-excerpt">${escapeHtml(ev.excerpt)}</code></li>`,
        )
        .join('') +
      '</ul></div>';
  }
  if (d.fix) {
    const steps = Array.isArray(d.fix.steps) ? d.fix.steps : [];
    html +=
      '<div class="card-section fix">' +
      `<h4>Fix: ${escapeHtml(d.fix.title)} <span class="badge risk risk-${escapeHtml(d.fix.risk)}">${escapeHtml(d.fix.risk)} risk</span></h4>` +
      '<ol class="steps">' +
      steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('') +
      '</ol>' +
      renderFixEdits(d, opts) +
      renderFixPatch(d) +
      '</div>';
  }
  return html + '</div>';
}

/** Well-formed edits of a diagnosis fix ({file, find, replace} strings), or []. */
export function fixEditsOf(d) {
  const edits = d && d.fix && Array.isArray(d.fix.edits) ? d.fix.edits : [];
  return edits.filter(
    (e) => e && typeof e.file === 'string' && e.file !== '' && typeof e.find === 'string' && e.find !== '' && typeof e.replace === 'string',
  );
}

/**
 * The edit list and the "Fix it" button of a fix with edits ('' without edits).
 * opts.hasZip: a .zip was uploaded in #source-input; otherwise the button is disabled with a note.
 */
function renderFixEdits(d, opts) {
  const edits = fixEditsOf(d);
  if (edits.length === 0) return '';
  const hasZip = Boolean(opts && opts.hasZip);
  return (
    '<div class="fix-edits" data-testid="fix-edits">' +
    '<h5>Code edits</h5><ul class="edit-list">' +
    edits
      .map(
        (e) =>
          `<li data-testid="fix-edit"><span class="edit-file">${escapeHtml(e.file)}</span>` +
          `<pre class="edit-find">${escapeHtml(e.find)}</pre>` +
          '<span class="edit-arrow">→</span>' +
          `<pre class="edit-replace">${escapeHtml(e.replace)}</pre></li>`,
      )
      .join('') +
    '</ul>' +
    `<button type="button" class="fix-it" data-testid="fix-it" data-rank="${escapeHtml(d.rank)}"${hasZip ? '' : ' disabled'}>Fix it</button>` +
    (hasZip ? '' : '<p class="fix-note" data-testid="fix-note">Upload the same project zip to apply this fix</p>') +
    '<p class="fix-message" data-testid="fix-message" hidden></p>' +
    '</div>'
  );
}

/** The unified-diff patch of a diagnosis fix (fix.patch), or '' when there is none. */
export function fixPatchOf(d) {
  const patch = d && d.fix ? d.fix.patch : undefined;
  return typeof patch === 'string' && patch.trim() !== '' ? patch : '';
}

/** The patch view and its "Download patch" button ('' without a patch). */
function renderFixPatch(d) {
  const patch = fixPatchOf(d);
  if (patch === '') return '';
  return (
    '<div class="fix-patch" data-testid="fix-patch"><h5>Patch</h5>' +
    `<pre class="patch-text" data-testid="patch-text">${escapeHtml(patch)}</pre>` +
    `<button type="button" class="download-patch secondary" data-testid="download-patch" data-rank="${escapeHtml(d.rank)}">Download patch</button>` +
    '</div>'
  );
}

/**
 * One <div data-testid="diagnosis-item"> per diagnosis, ranked 1..n.
 * opts.hasZip: whether a project .zip was uploaded (enables the "Fix it" buttons).
 */
export function renderDiagnosis(result, opts) {
  const list = result && Array.isArray(result.diagnosis) ? result.diagnosis.slice() : [];
  list.sort((a, b) => a.rank - b.rank);
  return list.map((d) => renderDiagnosisItem(d, opts)).join('');
}
