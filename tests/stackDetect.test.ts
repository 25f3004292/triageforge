import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogBundle } from '../src/tools/logParser.ts';
import { DEFAULT_CANDIDATES, SIGNALS_MAX, SIGNAL_TEXT_MAX, STACK_ANSWER_MAX, detectStack, parseStackAnswer } from '../src/tools/stackDetect.ts';
import type { StackDetection } from '../src/tools/stackDetect.ts';

function detect(files: { name: string; content: string }[], extraNames: string[] = []): StackDetection {
  const bundle = parseLogBundle(files, { defaultYear: 2026 });
  return detectStack(bundle, [...files.map((f) => f.name), ...extraNames]);
}

const PYTHON_LOG = [
  '2026-12-20 10:15:03,120 ERROR [worker] Unhandled exception in task',
  'Traceback (most recent call last):',
  '  File "/srv/app/tasks.py", line 42, in run',
  '    conn = pool.get()',
  '  File "/srv/app/db.py", line 10, in get',
  '    raise TimeoutError("pool exhausted")',
  'TimeoutError: pool exhausted',
  '',
].join('\n');

const NODE_LOG = [
  '2026-12-20T10:15:03.120Z ERROR [checkout] Unhandled error',
  "TypeError: Cannot read properties of undefined (reading 'id')",
  '    at getUser (/srv/app/routes/users.js:12:5)',
  '    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)',
  '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  '',
].join('\n');

const JAVA_LOG = [
  '2026-12-20 10:15:03,120 ERROR [orders] Request failed',
  'java.lang.NullPointerException: order is null',
  '\tat com.shop.orders.OrderService.place(OrderService.java:42)',
  '\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:897)',
  '',
].join('\n');

const GO_LOG = [
  '2026-12-20T10:15:03Z ERROR [api] panic: assignment to entry in nil map',
  '\t/app/handlers.go:88 +0x1d',
  'goroutine 1 [running]:',
  'main.main()',
  '\t/app/main.go:12 +0x1d',
  '',
].join('\n');

const AMBIGUOUS_LOG = [
  '2026-12-20T10:15:03.120Z ERROR [api] upstream connection refused',
  '2026-12-20T10:15:04.120Z ERROR [api] GET /api/v1/users.json failed with status 502',
  '2026-12-20T10:15:05.120Z WARN [api] retrying in 5s',
  '',
].join('\n');

describe('detectStack', () => {
  test('a Python traceback is confident Python, with line numbers of the continuation lines', () => {
    const d = detect([{ name: 'worker.log', content: PYTHON_LOG }]);
    assert.equal(d.language, 'Python');
    assert.equal(d.confident, true);
    assert.equal(d.framework, null);
    assert.equal(d.scores[0].language, 'Python');
    assert.equal(d.scores.length, 1);
    const tb = d.signals.find((s) => s.text.startsWith('Traceback'));
    assert.deepEqual(tb, { language: 'Python', framework: null, kind: 'trace_shape', file: 'worker.log', line: 2, text: 'Traceback (most recent call last):' });
    const frame = d.signals.find((s) => s.kind === 'trace_shape' && s.text.includes('tasks.py'));
    assert.equal(frame?.line, 3);
    const frame2 = d.signals.find((s) => s.kind === 'trace_shape' && s.text.includes('db.py'));
    assert.equal(frame2?.line, 5);
  });

  test('a Node.js stack with express is confident Node.js / Express', () => {
    const d = detect([{ name: 'checkout.log', content: NODE_LOG }]);
    assert.equal(d.language, 'Node.js');
    assert.equal(d.framework, 'Express');
    assert.equal(d.confident, true);
    const shapes = d.signals.filter((s) => s.kind === 'trace_shape');
    assert.deepEqual(shapes.map((s) => s.line), [3, 4, 5]);
  });

  test('a Java stack with Spring frames is confident Java / Spring', () => {
    const d = detect([{ name: 'orders.log', content: JAVA_LOG }]);
    assert.equal(d.language, 'Java');
    assert.equal(d.framework, 'Spring');
    assert.equal(d.confident, true);
  });

  test('a Go panic with goroutines is confident Go; panic counts only next to a .go:N frame', () => {
    const d = detect([{ name: 'api.log', content: GO_LOG }]);
    assert.equal(d.language, 'Go');
    assert.equal(d.confident, true);
    assert.ok(d.signals.some((s) => s.kind === 'trace_shape' && s.text.includes('panic: ')));
    assert.ok(d.signals.some((s) => s.kind === 'trace_shape' && s.text.startsWith('goroutine 1')));

    const bare = detect([{ name: 'api.log', content: '2026-12-20T10:15:03Z ERROR [api] panic: disk full\n' }]);
    assert.equal(bare.language, null);
    assert.deepEqual(bare.signals, []);
  });

  test('Ruby, PHP, .NET and Rust are each detected', () => {
    const cases: [string, string, string | null][] = [
      ['2026-12-20T10:15:03Z ERROR [web] NoMethodError: undefined method `name\' for nil\n' +
        "/app/app/controllers/users_controller.rb:14:in `show'\n", 'Ruby', null],
      ['[20-Dec-2026 10:15:03 UTC] PHP Fatal error:  Uncaught Error: Call to undefined function foo() in /var/www/html/index.php on line 12\n', 'PHP', null],
      ['2026-12-20 10:15:03,120 ERROR [billing] Unhandled exception\n' +
        'System.NullReferenceException: Object reference not set to an instance of an object.\n' +
        '   at Billing.Api.InvoiceController.Get(Int32 id) in /src/Billing.Api/InvoiceController.cs:line 27\n', '.NET', null],
      ["thread 'main' panicked at src/main.rs:10:5:\ncalled `Option::unwrap()` on a `None` value\n", 'Rust', null],
    ];
    for (const [content, language, framework] of cases) {
      const d = detect([{ name: 'svc.log', content }]);
      assert.equal(d.language, language, content);
      assert.equal(d.framework, framework, content);
      assert.equal(d.confident, true, content);
    }
  });

  test('a log without code signals gives language null, not confident, and the default candidates', () => {
    const d = detect([{ name: 'app.log', content: AMBIGUOUS_LOG }]);
    assert.deepEqual(d, { language: null, framework: null, confident: false, scores: [], signals: [], candidates: [...DEFAULT_CANDIDATES] });
    assert.deepEqual(d.candidates, ['Python', 'Node.js', 'Java', 'Go']);
  });

  test('two languages with equal weak scores are not confident; the candidates list both', () => {
    const content =
      '2026-12-20T10:15:03Z INFO [api] loading settings from settings.py\n' +
      '2026-12-20T10:15:04Z ERROR [api] gateway server.js returned 502\n';
    const d = detect([{ name: 'app.log', content }]);
    assert.equal(d.confident, false);
    assert.deepEqual(d.scores, [{ language: 'Python', score: 2 }, { language: 'Node.js', score: 2 }]);
    assert.equal(d.language, 'Python');
    assert.deepEqual(d.candidates, ['Python', 'Node.js']);
  });

  test('confident needs top >= 2 * second', () => {
    // Python trace shapes vs one Node trace shape: 9+ vs 3+ -> confident only if double.
    const mixed = PYTHON_LOG + '2026-12-20 10:16:00,000 ERROR [worker] proxy failed\n    at call (/srv/proxy/index.js:1:2)\n';
    const d = detect([{ name: 'worker.log', content: mixed }]);
    assert.equal(d.scores[0].language, 'Python');
    assert.equal(d.scores[1].language, 'Node.js');
    assert.equal(d.confident, d.scores[0].score >= 2 * d.scores[1].score);
    assert.equal(d.confident, true);

    const even = detect([{ name: 'a.log', content: '2026-12-20T10:15:03Z ERROR [a] boom\nTraceback (most recent call last):\n    at call (/srv/x.js:1:2)\n' }]);
    assert.equal(even.confident, false);
  });

  test('each (language, kind) counts at most 3 times', () => {
    const many = Array.from({ length: 6 }, () => PYTHON_LOG).join('');
    const d = detect([{ name: 'worker.log', content: many }]);
    // trace_shape 3 x 3 + file_ending 3 x 2.
    assert.deepEqual(d.scores, [{ language: 'Python', score: 15 }]);
  });

  test('at most 10 signals, strongest first, texts at most 120 chars', () => {
    const long = '  File "/srv/app/' + 'x'.repeat(300) + '.py", line 1, in f\n';
    const many = Array.from({ length: 6 }, () => PYTHON_LOG).join('') + '2026-12-20 10:15:03,120 ERROR [worker] boom\n' + long;
    const d = detect([{ name: 'worker.log', content: many }]);
    assert.equal(d.signals.length, SIGNALS_MAX);
    const weight = { trace_shape: 3, file_ending: 2, keyword: 1, service_name: 1 } as const;
    for (let i = 1; i < d.signals.length; i++) assert.ok(weight[d.signals[i].kind] <= weight[d.signals[i - 1].kind]);
    const all = detectStack(parseLogBundle([{ name: 'w.log', content: '2026-12-20 10:15:03,120 ERROR [w] boom\n' + long }]), []);
    for (const s of all.signals) assert.ok(s.text.length <= SIGNAL_TEXT_MAX);
  });

  test('uploaded file names and service names are signals', () => {
    const d = detect([{ name: 'app.log', content: AMBIGUOUS_LOG }], ['main.go']);
    assert.deepEqual(d.signals, [{ language: 'Go', framework: null, kind: 'file_ending', file: 'main.go', line: 0, text: 'main.go' }]);
    assert.equal(d.language, 'Go');
    assert.equal(d.confident, false, 'one file name alone (score 2) is not confident');

    const svc = detect([{ name: 'django.log', content: '2026-12-20T10:15:03Z ERROR request failed\n' }]);
    assert.equal(svc.signals[0].kind, 'service_name');
    assert.equal(svc.language, 'Python');
    assert.equal(svc.framework, 'Django');
  });

  test('a framework counts only for its own language', () => {
    const content = PYTHON_LOG + '2026-12-20 10:16:00,000 WARN [worker] upstream express-gateway slow\n';
    const d = detect([{ name: 'worker.log', content }]);
    assert.equal(d.language, 'Python');
    assert.equal(d.framework, null);
    const withDjango = detect([{ name: 'worker.log', content: PYTHON_LOG.replace('/srv/app/tasks.py', '/usr/lib/python3/site-packages/django/core/handlers.py') }]);
    assert.equal(withDjango.framework, 'Django');
  });

  test('is deterministic and never throws on an empty bundle', () => {
    const files = [{ name: 'worker.log', content: PYTHON_LOG }, { name: 'checkout.log', content: NODE_LOG }];
    assert.deepEqual(detect(files), detect(files));
    const empty = detectStack({ files: [], services: [], errors: [], timeRange: { start: null, end: null } }, []);
    assert.equal(empty.language, null);
    assert.equal(empty.confident, false);
    assert.equal(empty.candidates.length, 4);
  });
});

describe('parseStackAnswer', () => {
  const cases: [string, string | null, string | null][] = [
    ['Python', 'Python', null],
    ['py', 'Python', null],
    ['Django', 'Python', 'Django'],
    ['python + fastapi', 'Python', 'FastAPI'],
    ['node with express', 'Node.js', 'Express'],
    ['Node.js', 'Node.js', null],
    ['TypeScript', 'Node.js', null],
    ['js', 'Node.js', null],
    ['Next.js', 'Node.js', 'Next.js'],
    ['golang gin', 'Go', 'Gin'],
    ['Go', 'Go', null],
    ['Java', 'Java', null],
    ['Spring Boot', 'Java', 'Spring'],
    ['C#', '.NET', null],
    ['dotnet', '.NET', null],
    ['ASP.NET Core', '.NET', 'ASP.NET'],
    ['RoR', 'Ruby', 'Rails'],
    ['ruby', 'Ruby', null],
    ['PHP / Laravel', 'PHP', 'Laravel'],
    ['rust', 'Rust', null],
    ['I am not sure', null, null],
    ['', null, null],
  ];
  for (const [answer, language, framework] of cases) {
    test(JSON.stringify(answer), () => {
      assert.deepEqual(parseStackAnswer(answer), { language, framework });
    });
  }

  test('a framework of another language is dropped', () => {
    assert.deepEqual(parseStackAnswer('Python, behind an express proxy'), { language: 'Python', framework: null });
  });

  test('STACK_ANSWER_MAX is 200', () => {
    assert.equal(STACK_ANSWER_MAX, 200);
  });
});
