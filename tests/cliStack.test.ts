// CLI --stack parsing, the options built for triage(), and the terminal stack question
// (src/cli.ts). No network, no model, no real TTY: streams are PassThrough pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  USAGE,
  cliTriageRequest,
  formatStackQuestion,
  parseArgs,
  parseStackValue,
  readStackReply,
  runCli,
  terminalAskUser,
} from '../src/cli.ts';
import { STACK_ANSWER_MAX } from '../src/tools/stackDetect.ts';

const files = [{ name: 'app.log', content: 'ERROR boom\n' }];
const question = { text: 'Which language and framework does this service use?', options: ['python', 'node'] };
const ask = async () => 'never used here';

test('--stack <value> and --stack=<value> are parsed and trimmed', () => {
  assert.deepEqual(parseArgs(['app.log', '--stack', 'python fastapi']), { logs: ['app.log'], src: [], stack: 'python fastapi' });
  assert.deepEqual(parseArgs(['--stack=  python fastapi ', 'app.log']), { logs: ['app.log'], src: [], stack: 'python fastapi' });
  assert.deepEqual(parseArgs(['app.log', '--src', 'srcdir', '--stack=node express']), {
    logs: ['app.log'],
    src: ['srcdir'],
    stack: 'node express',
  });
  // No --stack: no stack key at all.
  assert.deepEqual(parseArgs(['app.log']), { logs: ['app.log'], src: [] });
});

test('a missing, empty, too long or repeated --stack is a usage error', () => {
  assert.equal(parseArgs(['app.log', '--stack']), null);
  assert.equal(parseArgs(['app.log', '--stack=']), null);
  assert.equal(parseArgs(['app.log', '--stack', '   ']), null);
  assert.equal(parseArgs(['app.log', '--stack', '--src', 'x']), null);
  assert.equal(parseArgs(['app.log', '--stack', 'x'.repeat(STACK_ANSWER_MAX + 1)]), null);
  assert.equal(parseArgs(['app.log', '--stack=python', '--stack=node']), null);
  assert.equal(parseStackValue('x'.repeat(STACK_ANSWER_MAX)), 'x'.repeat(STACK_ANSWER_MAX));
  // A stack the detector does not know is still accepted; the agents get it as given.
  assert.equal(parseStackValue('elixir phoenix'), 'elixir phoenix');
});

test('runCli prints the usage and exits 2 for a bad --stack, and rejects --stack in --repo/--test mode', async () => {
  const errs: string[] = [];
  const deps = { out: () => {}, err: (t: string) => errs.push(t), fetch: () => Promise.reject(new Error('no network in this test')) };
  const env = { GEMINI_API_KEY: 'test-key-not-real' };
  assert.equal(await runCli(['app.log', '--stack'], env, deps), 2);
  assert.equal(await runCli(['app.log', '--stack=' + 'y'.repeat(STACK_ANSWER_MAX + 1)], env, deps), 2);
  assert.equal(await runCli(['--repo', '.', '--test', 'npm test', '--stack', 'python'], env, deps), 2);
  assert.equal(errs.length, 3);
  assert.ok(errs.every((e) => e === USAGE));
  assert.match(USAGE, /--stack/);
});

test('--stack becomes input.stackAnswer and no askUser is passed, even on a terminal', () => {
  const args = parseArgs(['app.log', '--stack', 'python fastapi'])!;
  const req = cliTriageRequest(args, files, [], true, ask);
  assert.deepEqual(req.input, { files, stackAnswer: 'python fastapi' });
  assert.equal(req.askUser, undefined);
});

test('without --stack, askUser is given only when interactive', () => {
  const args = parseArgs(['app.log'])!;
  const tty = cliTriageRequest(args, files, [], true, ask);
  assert.equal(tty.askUser, ask);
  assert.deepEqual(tty.input, { files });
  const piped = cliTriageRequest(args, files, [], false, ask);
  assert.equal(piped.askUser, undefined);
  assert.equal('stackAnswer' in piped.input, false);
  const sources = [{ path: 'a.py', content: 'x = 1\n' }];
  assert.deepEqual(cliTriageRequest(args, files, sources, false, undefined).input, { files, sources });
});

test('the terminal question shows numbered options; a number picks one, empty skips', () => {
  const text = formatStackQuestion(question);
  assert.ok(text.startsWith(question.text + '\n'));
  assert.match(text, /\n {2}1\. python\n {2}2\. node\n/);
  assert.equal(readStackReply('2', question), 'node');
  assert.equal(readStackReply('  python fastapi ', question), 'python fastapi');
  assert.equal(readStackReply('7', question), '7');
  assert.equal(readStackReply('   ', question), null);
  assert.equal(readStackReply('z'.repeat(STACK_ANSWER_MAX + 50), question)?.length, STACK_ANSWER_MAX);
  assert.doesNotMatch(formatStackQuestion({ text: 'Which stack?', options: [] }), /1\./);
});

test('terminalAskUser prints the question and returns the typed line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (c: Buffer) => {
    shown += c.toString();
  });
  const pending = terminalAskUser(input, output)(question);
  input.write('1\n');
  assert.equal(await pending, 'python');
  assert.match(shown, /Which language and framework/);
  assert.match(shown, /1\. python/);
});

test('terminalAskUser returns null on an empty line or end of input', async () => {
  const a = new PassThrough();
  const pendingEmpty = terminalAskUser(a, new PassThrough())(question);
  a.write('\n');
  assert.equal(await pendingEmpty, null);

  const b = new PassThrough();
  const pendingEnd = terminalAskUser(b, new PassThrough())(question);
  b.end();
  assert.equal(await pendingEnd, null);
});
