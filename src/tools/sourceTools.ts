// Tools the root-cause agent may call on the user's source files (Gemini function
// calling): list_source_files and read_source_file. Arguments come from the model,
// so they are validated here; bad arguments give {ok:false,error} and never throw.
import type { AgentToolbox } from '../agents/types.ts';
import type { ToolDeclaration } from '../models/types.ts';
import { LINE_TRUNCATION_MARKER } from '../guardrails/sanitize.ts';
import { TOOL_RESULT_MAX_CHARS, fitResult } from './agentTools.ts';
import { resolveSourcePath } from './sourceFiles.ts';
import type { SourceTree } from './sourceFiles.ts';

export const READ_WINDOW_LINES = 120;
export const READ_LINE_MAX_CHARS = 300;
const DEFAULT_LIST_MAX = 100;
const MAX_LIST_MAX = 200;
const MAX_CONTAINS = 200;
const MAX_PATH_ARG = 500;

export const SOURCE_TOOL_DECLARATIONS: ToolDeclaration[] = [
  {
    name: 'list_source_files',
    description:
      'Lists the source files the user added next to the logs, with their line counts. ' +
      'Optionally only paths that contain a case-insensitive substring.',
    parameters: {
      type: 'OBJECT',
      properties: {
        contains: { type: 'STRING', description: 'Only paths that contain this text (case-insensitive, 1 to 200 characters).' },
        max: { type: 'INTEGER', description: 'Maximum files to return, 1 to 200 (default 100).' },
      },
    },
  },
  {
    name: 'read_source_file',
    description:
      'Reads numbered lines of one source file (at most 120 lines per call). ' +
      'Without startLine it starts at line 1; nextStartLine tells where to continue.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'The source file path, as listed by list_source_files.' },
        startLine: { type: 'INTEGER', description: 'First line to read (1-based, default 1).' },
        endLine: { type: 'INTEGER', description: 'Last line to read (at least startLine; at most startLine + 119).' },
      },
      required: ['path'],
    },
  },
];

type RunResult = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function capLine(text: string): string {
  if (text.length <= READ_LINE_MAX_CHARS) return text;
  let end = READ_LINE_MAX_CHARS;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end) + LINE_TRUNCATION_MARKER;
}

function listFiles(tree: SourceTree, args: Record<string, unknown>): RunResult {
  const contains = args.contains;
  if (contains !== undefined && (typeof contains !== 'string' || contains.length < 1 || contains.length > MAX_CONTAINS)) {
    return { ok: false, error: `list_source_files: contains must be a string of 1 to ${MAX_CONTAINS} characters` };
  }
  let max = DEFAULT_LIST_MAX;
  const rawMax = args.max;
  if (rawMax !== undefined) {
    if (!isInt(rawMax) || rawMax < 1 || rawMax > MAX_LIST_MAX) {
      return { ok: false, error: `list_source_files: max must be an integer from 1 to ${MAX_LIST_MAX}` };
    }
    max = rawMax;
  }
  const needle = typeof contains === 'string' ? contains.toLowerCase() : null;
  const matching = needle === null ? tree.files : tree.files.filter((f) => f.path.toLowerCase().indexOf(needle) >= 0);
  const files = matching.slice(0, max).map((f) => ({ path: f.path, lines: f.lines }));
  const result = { total: matching.length, files, truncated: matching.length > files.length };
  return { ok: true, result: fitResult(result, ['files']) };
}

function readFile(tree: SourceTree, args: Record<string, unknown>): RunResult {
  const p = args.path;
  if (typeof p !== 'string' || p.length < 1 || p.length > MAX_PATH_ARG) {
    return { ok: false, error: `read_source_file: path must be a string of 1 to ${MAX_PATH_ARG} characters` };
  }
  const rawStart = args.startLine;
  const rawEnd = args.endLine;
  const hasStart = rawStart !== undefined;
  const hasEnd = rawEnd !== undefined;
  if (hasStart && (!isInt(rawStart) || rawStart < 1)) {
    return { ok: false, error: 'read_source_file: startLine must be an integer of at least 1' };
  }
  const startLine = isInt(rawStart) ? rawStart : 1;
  if (hasEnd && (!isInt(rawEnd) || rawEnd < startLine)) {
    return { ok: false, error: 'read_source_file: endLine must be an integer of at least startLine' };
  }
  const requestedEnd = isInt(rawEnd) ? rawEnd : null;
  const found = resolveSourcePath(tree, p);
  if (found.file === null) {
    if (found.candidates.length > 0) {
      return { ok: false, error: `read_source_file: ${p} matches several source files: ${found.candidates.join(', ')}; use one exact path` };
    }
    return { ok: false, error: `read_source_file: no source file matches ${p}; call list_source_files` };
  }
  const file = found.file;
  const totalLines = file.lines;
  if (startLine > totalLines && !(totalLines === 0 && !hasStart)) {
    return { ok: false, error: `read_source_file: startLine ${startLine} is past the end of ${file.path} (it has ${totalLines} lines)` };
  }
  const windowEnd = startLine + READ_WINDOW_LINES - 1;
  const endLine = Math.min(totalLines, requestedEnd !== null ? Math.min(requestedEnd, windowEnd) : windowEnd);
  const all = file.text.split('\n');
  const lines: { n: number; text: string }[] = [];
  for (let n = startLine; n <= endLine; n++) lines.push({ n, text: capLine(all[n - 1] ?? '') });

  const shape = (list: { n: number; text: string }[], truncated: boolean): Record<string, unknown> => {
    const last = list.length > 0 ? list[list.length - 1].n : startLine - 1;
    const out: Record<string, unknown> = {
      path: file.path,
      totalLines,
      startLine,
      endLine: last,
      lines: list,
      nextStartLine: last < totalLines ? last + 1 : null,
    };
    if (truncated) out.truncated = true;
    return out;
  };
  let result = shape(lines, false);
  const fitted = fitResult(result, ['lines']);
  if (fitted !== result) {
    // fitResult dropped lines from the end: fix endLine and nextStartLine, then make sure it still fits.
    const kept = (fitted.lines as { n: number; text: string }[]).slice();
    result = shape(kept, true);
    while (kept.length > 1 && JSON.stringify(result).length > TOOL_RESULT_MAX_CHARS) {
      kept.pop();
      result = shape(kept, true);
    }
  }
  return { ok: true, result };
}

/** The source-reading tools over one run's source tree. */
export function createSourceToolbox(tree: SourceTree): AgentToolbox {
  return {
    declarations: SOURCE_TOOL_DECLARATIONS,
    run(name: string, rawArgs: unknown): RunResult {
      const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
      if (!isPlainObject(args)) return { ok: false, error: `${name}: arguments must be an object` };
      try {
        switch (name) {
          case 'list_source_files':
            return listFiles(tree, args);
          case 'read_source_file':
            return readFile(tree, args);
          default:
            return { ok: false, error: `unknown tool ${name}` };
        }
      } catch (err) {
        return { ok: false, error: `${name} failed: ${err instanceof Error ? err.message || err.name : String(err)}` };
      }
    },
  };
}

/** One toolbox over several: declarations in order, each call sent to the box that declares it. Throws on a duplicate name. */
export function mergeToolboxes(...boxes: AgentToolbox[]): AgentToolbox {
  const owner = new Map<string, AgentToolbox>();
  const declarations: ToolDeclaration[] = [];
  for (const box of boxes) {
    for (const d of box.declarations) {
      if (owner.has(d.name)) throw new Error(`mergeToolboxes: tool ${d.name} is declared twice`);
      owner.set(d.name, box);
      declarations.push(d);
    }
  }
  return {
    declarations,
    run(name: string, args: unknown): RunResult {
      const box = typeof name === 'string' ? owner.get(name) : undefined;
      if (!box) return { ok: false, error: `unknown tool ${name}` };
      return box.run(name, args);
    },
  };
}
