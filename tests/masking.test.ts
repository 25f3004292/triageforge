// Tests for the masking guardrail (src/guardrails/mask.ts) and its wiring in triage().
// Fake token values are built by concatenation so secret scanners don't flag this file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Masker, isSecretKey, maskText } from '../src/guardrails/mask.ts';
import { triage } from '../src/orchestrator/orchestrator.ts';
import type { TriageModel, TriageModelRequest } from '../src/agents/types.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import { createStandInModel } from './support/standInModel.ts';

const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));

function sampleFiles(): { dir: string; name: string; content: string }[] {
  const out: { dir: string; name: string; content: string }[] = [];
  for (const dir of readdirSync(samplesDir).sort()) {
    if (!statSync(join(samplesDir, dir)).isDirectory()) continue;
    for (const name of readdirSync(join(samplesDir, dir)).sort()) {
      if (name === 'expected.json') continue;
      out.push({ dir, name, content: readFileSync(join(samplesDir, dir, name), 'utf8') });
    }
  }
  return out;
}

function m(text: string): string {
  return maskText(text).text;
}

const JWT = 'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJ' + 'zdWIiOiIxMjM0In0.abcDEF123_-xyz';
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const GOOGLE = 'AIza' + 'A'.repeat(35);
const GITHUB = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k';
const GITHUB_PAT = 'github_pat_' + '11ABCDEFG_0123456789abcdef';
const SLACK = 'xoxb-' + '1234567890-abcdef';
const STRIPE = 'sk_' + 'live_' + 'abcdefghij1234';

describe('maskText: clean text and placeholders', () => {
  test('clean text comes back byte-identical with zero counts', () => {
    const text = 'INFO [api] started in 12ms\r\nversion 1.2.3 build 4.5\n\ttabs and ünïcode ✓\n';
    const r = maskText(text);
    assert.equal(r.text, text);
    assert.deepEqual(r.counts, { secrets: 0, emails: 0, ips: 0 });
    assert.equal(m(''), '');
  });

  test('same value gets the same placeholder for the whole run; n counts distinct values per kind', () => {
    const masker = new Masker();
    const a = masker.mask('from 10.0.0.1 to 10.0.0.2 by bob@example.com');
    const b = masker.mask('again 10.0.0.2 and 10.0.0.1, then alice@example.com, bob@example.com');
    assert.equal(a, 'from [IP_1] to [IP_2] by [EMAIL_1]');
    assert.equal(b, 'again [IP_2] and [IP_1], then [EMAIL_2], [EMAIL_1]');
    assert.deepEqual(masker.counts(), { secrets: 0, emails: 3, ips: 4 });
  });

  test('masking is idempotent: a second pass changes nothing and counts nothing', () => {
    const text = [
      '-----BEGIN RSA PRIVATE KEY-----', 'MIIabc', '-----END RSA PRIVATE KEY-----',
      'postgres://app:hunter2@db.internal:5432/app',
      'Authorization: Bearer ' + JWT,
      'authorization=Basic dXNlcjpwYXNz',
      '"authorization": "Token abc123def456"',
      'key ' + AWS + ' and ' + GOOGLE,
      'password=hunter2 "apiKey": "xyz" token: Bearer abcdef123456',
      'mail bob@example.com from 10.1.2.3:80 and fe80::1',
    ].join('\n');
    const masker = new Masker();
    const once = masker.mask(text);
    const before = masker.counts();
    const twice = masker.mask(once);
    assert.equal(twice, once);
    assert.deepEqual(masker.counts(), before);
    const fresh = maskText(once);
    assert.equal(fresh.text, once);
    assert.deepEqual(fresh.counts, { secrets: 0, emails: 0, ips: 0 });
  });
});

describe('rule 1: PEM private-key blocks', () => {
  test('a full block becomes one placeholder and keeps the line count', () => {
    const text = 'before\n-----BEGIN PRIVATE KEY-----\nMIIEv\nQIBAD\n-----END PRIVATE KEY-----\nafter';
    const out = m(text);
    assert.equal(out, 'before\n[SECRET_1]\n\n\n\nafter');
    assert.equal(out.split('\n').length, text.split('\n').length);
  });

  test('typed keys (RSA, EC, OPENSSH) and an unterminated block run to the end of the text', () => {
    assert.equal(m('-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----'), '[SECRET_1]\n\n');
    const open = 'x\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn\nNzaC1\n';
    const out = m(open);
    assert.equal(out, 'x\n[SECRET_1]\n\n\n');
    assert.equal(out.split('\n').length, open.split('\n').length);
  });

  test('public keys and certificates are not private keys', () => {
    const cert = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    assert.equal(m(cert), cert);
  });
});

describe('rule 2: credentials in a URL', () => {
  test('only user:pass is replaced; the host stays visible', () => {
    assert.equal(m('DATABASE_URL=postgres://app:s3cret@db.internal:5432/app'), 'DATABASE_URL=postgres://[SECRET_1]@db.internal:5432/app');
    assert.equal(m('redis://default:pw@10.0.0.5:6379'), 'redis://[SECRET_1]@[IP_1]:6379');
  });

  test('scheme://user@host without a password is left alone (and not an e-mail)', () => {
    const text = 'DATABASE_URL=postgres://app@db.internal:5432/app';
    assert.equal(m(text), text);
  });
});

describe('rule 3: Authorization values and bare Bearer tokens', () => {
  test('header, query and JSON forms keep the scheme word', () => {
    assert.equal(m('Authorization: Bearer ' + JWT), 'Authorization: Bearer [SECRET_1]');
    assert.equal(m('authorization=Basic dXNlcjpwYXNz'), 'authorization=Basic [SECRET_1]');
    assert.equal(m('{"authorization": "Token abc123def456"}'), '{"authorization": "Token [SECRET_1]"}');
    assert.equal(m('Authorization: Digest abc123'), 'Authorization: Digest [SECRET_1]');
    assert.equal(m('Authorization: rawcredential99'), 'Authorization: [SECRET_1]');
  });

  test('a bare Bearer token elsewhere is replaced, prose is not', () => {
    assert.equal(m('sent Bearer abc.def-123_xyz to upstream'), 'sent Bearer [SECRET_1] to upstream');
    const prose = 'rejected: missing Bearer token';
    assert.equal(m(prose), prose);
  });

  test('rule 5 leaves an Authorization value alone (masked once, counted once)', () => {
    const r = maskText('token: Bearer abcdef123456');
    assert.equal(r.text, 'token: Bearer [SECRET_1]');
    assert.equal(r.counts.secrets, 1);
  });
});

describe('rule 4: known token shapes', () => {
  for (const [name, value] of [
    ['JWT', JWT], ['AWS', AWS], ['Google', GOOGLE], ['GitHub', GITHUB], ['GitHub PAT', GITHUB_PAT], ['Slack', SLACK], ['Stripe', STRIPE],
  ] as const) {
    test(`${name} token anywhere in a line`, () => {
      const out = m(`msg="calling with ${value} now"`);
      assert.equal(out, 'msg="calling with [SECRET_1] now"');
      assert.ok(!out.includes(value));
    });
  }
});

describe('rule 5: key/value pairs', () => {
  test('key=value, key: value and "key": "value" (quotes kept, JSON still parses)', () => {
    assert.equal(m('password=hunter2 user=bob'), 'password=[SECRET_1] user=bob');
    assert.equal(m('db_password: hunter2'), 'db_password: [SECRET_1]');
    const json = m('{"apiKey": "abc", "client_secret":"def", "n": 1}');
    assert.equal(json, '{"apiKey": "[SECRET_1]", "client_secret":"[SECRET_2]", "n": 1}');
    assert.deepEqual(JSON.parse(json), { apiKey: '[SECRET_1]', client_secret: '[SECRET_2]', n: 1 });
    assert.equal(m("secret='abc def'"), "secret='[SECRET_1]'");
  });

  test('the value ends at whitespace , ; & ) or ]', () => {
    assert.equal(m('GET /cb?token=abc123&page=2'), 'GET /cb?token=[SECRET_1]&page=2');
    assert.equal(m('(pwd=xyz) [session_id=s1] cookie=c1; Path=/ auth=a1, next'), '(pwd=[SECRET_1]) [session_id=[SECRET_2]] cookie=[SECRET_3]; Path=/ auth=[SECRET_4], next');
  });

  test('key parts: last part or last two joined, camelCase and - . _ split', () => {
    for (const k of ['password', 'DB_PASSWORD', 'passwd', 'pwd', 'secret', 'AWS_SECRET', 'token', 'accessToken', 'apikey', 'apiKey', 'X-Api-Key',
      'api_key', 'aws.access_key', 'private_key', 'clientSecret', 'auth', 'credential', 'credentials', 'sessionId', 'SESSIONID', 'Set-Cookie']) {
      assert.ok(isSecretKey(k), k);
    }
    for (const k of ['authorized', 'author', 'tokens_used', 'auth_service_url', 'SESSION_TTL_SECONDS', 'user', 'keyspace', 'passwordless']) {
      assert.ok(!isSecretKey(k), k);
    }
    const text = 'connection authorized: user=orders author=me tokens_used=12 auth_service_url=http://auth.internal';
    assert.equal(m(text), text);
  });

  test('empty, null, ***, <redacted>, placeholders and scheme+placeholder are left alone', () => {
    for (const text of ['password=', 'password= next', 'password=null', 'password=***', 'password=<redacted>', '"token": ""', 'secret=[SECRET_4]', 'auth: Bearer [SECRET_2]']) {
      const r = maskText(text);
      assert.equal(r.text, text, text);
      assert.equal(r.counts.secrets, 0, text);
    }
  });
});

describe('rule 6: e-mail addresses', () => {
  test('addresses are replaced', () => {
    assert.equal(m('user jane.doe+ops@mail.example.co.uk logged in'), 'user [EMAIL_1] logged in');
  });

  test('URL userinfo, systemd units and names without a letter TLD are skipped', () => {
    for (const text of [
      'postgres://app@db.internal:5432/app',
      'systemd[1]: postgresql@16-main.service: Main process exited',
      'getty@tty1.service sshd@0.socket backup@daily.timer',
      'rolling out release api@4.8.2',
      'celery@report-worker-7d9f ready',
    ]) {
      assert.equal(m(text), text, text);
    }
  });
});

describe('rule 7: IP addresses', () => {
  test('IPv4 keeps :port; IPv6 forms are masked', () => {
    assert.equal(m('connect ECONNREFUSED 10.0.4.12:6380'), 'connect ECONNREFUSED [IP_1]:6380');
    assert.equal(m('listen 0.0.0.0:8080 (10.0.5.3)'), 'listen [IP_1]:8080 ([IP_2])');
    assert.equal(m('peer 2001:db8::8a2e:370:7334 and ::1 and [fe80::1]:443'), 'peer [IP_1] and [IP_2] and [[IP_3]]:443');
    assert.equal(m('from 2001:0db8:85a3:0000:0000:8a2e:0370:7334.'), 'from [IP_1].');
    assert.equal(m('addr fe80::1: refused'), 'addr [IP_1]: refused');
  });

  test('timestamps, versions, C++ names and invalid octets are not IPs', () => {
    for (const text of [
      '16:45:21 and 2026-12-22T16:45:21.123Z and [21/Dec/2026:23:55:02 +0000]',
      'Foo::Bad std::vector ::',
      'version 1.2.3, kube-probe/1.31, okhttp/4.12.0, Windows NT 10.0',
      '999.1.1.1 and 1.2.3.4.5',
      'mac aa:bb:cc:dd:ee:ff and 12:34:56:78',
      '(10:certificate has expired)',
    ]) {
      assert.equal(m(text), text, text);
    }
  });
});

describe('rule order: each piece of text is masked by at most one rule', () => {
  test('a JWT in an Authorization header is one secret; an IP inside a secret value is not counted again', () => {
    const r = maskText('Authorization: Bearer ' + JWT + ' password=10.0.0.1 mail=bob@example.com');
    assert.equal(r.text, 'Authorization: Bearer [SECRET_1] password=[SECRET_2] mail=[EMAIL_1]');
    assert.deepEqual(r.counts, { secrets: 2, emails: 1, ips: 0 });
  });
});

describe('bundled samples', () => {
  test('known false positives stay unmasked; only IPs are masked; line counts and idempotency hold', () => {
    for (const f of sampleFiles()) {
      const r = maskText(f.content);
      const where = `${f.dir}/${f.name}`;
      assert.equal(r.text.split('\n').length, f.content.split('\n').length, where);
      assert.equal(r.counts.secrets, 0, where);
      assert.equal(r.counts.emails, 0, where);
      assert.equal(maskText(r.text).text, r.text, where);
      for (const keep of ['postgresql@16-main.service', 'api@4.8.2', 'celery@report-worker-7d9f', 'postgres://app@db.internal:5432/app',
        'connection authorized: user=orders', 'SESSION_TTL_SECONDS=86400', 'shop.example.com']) {
        if (f.content.includes(keep)) assert.ok(r.text.includes(keep), `${where}: ${keep}`);
      }
      assert.doesNotMatch(r.text, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, where);
    }
  });
});

describe('triage() wiring', () => {
  const SECRETS = ['hunter2', JWT, AWS, 'bob@example.com', '10.0.4.12', '203.0.113.9', 'leaky@corp.example.org', 'MIIEvQIBADANB'];
  const files = [
    {
      name: 'api.log',
      content: [
        '2026-12-21T09:06:00.000Z INFO [api] boot password=hunter2 user=svc',
        '2026-12-21T09:06:01.000Z ERROR [api] connect ECONNREFUSED 10.0.4.12:6380 for bob@example.com',
        '2026-12-21T09:06:02.000Z ERROR [api] upstream 203.0.113.9 rejected Authorization: Bearer ' + JWT,
        '2026-12-21T09:06:03.000Z ERROR [api] aws key ' + AWS + ' denied',
        '-----BEGIN PRIVATE KEY-----',
        'MIIEvQIBADANB',
        '-----END PRIVATE KEY-----',
        '2026-12-21T09:06:04.000Z ERROR [api] connect ECONNREFUSED 10.0.4.12:6380',
      ].join('\n'),
    },
    { name: 'leaky@corp.example.org.txt', content: 'REDIS_URL=redis://10.0.4.12:6380\n' },
  ];

  function recording(): { model: TriageModel; requests: TriageModelRequest[] } {
    const inner = createStandInModel();
    const requests: TriageModelRequest[] = [];
    return { requests, model: { name: inner.name, complete: (req) => { requests.push(req); return inner.complete(req); } } };
  }

  test('no original secret, e-mail or IP reaches any prompt, the trace or the result', async () => {
    const { model, requests } = recording();
    const result = await triage({ files }, { model, defaultYear: 2026 });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.ok(requests.length >= 5);
    const sent = JSON.stringify(requests.map((r) => ({ system: r.system, prompt: r.prompt, input: r.input })));
    const returned = JSON.stringify(result);
    for (const s of SECRETS) {
      assert.ok(!sent.includes(s), 'prompt leaks ' + s);
      assert.ok(!returned.includes(s), 'result leaks ' + s);
    }
    assert.ok(sent.includes('[IP_1]:6380'));
    assert.ok(!result.files.some((n) => n.includes('@')));
  });

  test('guardrails.masked counts and a mask_sensitive event right after sanitize_input', async () => {
    const { model } = recording();
    const result = await triage({ files }, { model, defaultYear: 2026 });
    const masked = result.guardrails?.masked;
    assert.ok(masked);
    assert.ok(masked.secrets >= 4, JSON.stringify(masked));
    assert.ok(masked.emails >= 2, JSON.stringify(masked));
    assert.ok(masked.ips >= 4, JSON.stringify(masked));
    const names = result.trace.map((e) => e.name);
    const at = names.indexOf('mask_sensitive');
    assert.equal(names[at - 1], 'sanitize_input');
    const event = result.trace[at];
    assert.equal(event.kind, 'guardrail');
    assert.equal(event.status, 'ok');
    assert.deepEqual(event.input, { files: 2 });
    const output = event.output as { secrets: number; emails: number; ips: number; replacements: { placeholder: string; kind: string; count: number }[] };
    assert.deepEqual({ secrets: output.secrets, emails: output.emails, ips: output.ips }, masked);
    assert.ok(output.replacements.length > 0);
    for (const r of output.replacements) {
      assert.deepEqual(Object.keys(r).sort(), ['count', 'kind', 'placeholder']);
      assert.match(r.placeholder, /^\[(SECRET|EMAIL|IP)_\d+\]$/);
      assert.ok(r.count > 0);
    }
    const sum = (kind: string): number => output.replacements.filter((r) => r.kind === kind).reduce((n, r) => n + r.count, 0);
    assert.deepEqual({ secrets: sum('secret'), emails: sum('email'), ips: sum('ip') }, masked);
    const traced = JSON.stringify(event);
    for (const s of SECRETS) assert.ok(!traced.includes(s), 'trace leaks ' + s);
  });

  test('Masker.replacements lists placeholders in creation order with kind and count, never the originals', () => {
    const masker = new Masker();
    masker.mask('password=hunter2 to bob@example.com, again password=hunter2 from 10.1.2.3');
    const reps = masker.replacements();
    assert.deepEqual(reps, [
      { placeholder: '[SECRET_1]', kind: 'secret', count: 2 },
      { placeholder: '[EMAIL_1]', kind: 'email', count: 1 },
      { placeholder: '[IP_1]', kind: 'ip', count: 1 },
    ]);
    const text = JSON.stringify(reps);
    for (const s of ['hunter2', 'bob@example.com', '10.1.2.3']) assert.ok(!text.includes(s));
    assert.deepEqual(new Masker().replacements(), []);
  });

  test('every run has guardrails.masked and the event, even with nothing to mask', async () => {
    const result = await triage(
      { files: [{ name: 'app.log', content: '2026-12-21T09:06:01.000Z ERROR [app] disk full: No space left on device\n' }] },
      { model: createStandInModel(), defaultYear: 2026 },
    );
    assert.deepEqual(result.guardrails?.masked, { secrets: 0, emails: 0, ips: 0 });
    assert.ok(result.trace.some((e) => e.kind === 'guardrail' && e.name === 'mask_sensitive' && e.status === 'ok'));
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
  });

  test('the PEM block keeps its line count, so later line numbers stay right', async () => {
    const { model, requests } = recording();
    await triage({ files }, { model, defaultYear: 2026 });
    const sent = JSON.stringify(requests.map((r) => r.input));
    // The last ERROR line is line 8 both before and after masking.
    assert.match(sent, /"line":8[,}][^}]*ECONNREFUSED \[IP_1\]:6380/);
  });

  test('masking again after sanitize catches what sanitizing exposes', async () => {
    // The NUL hides the key from the first pass; sanitizeFiles strips it, the second pass masks the value.
    const content = '2026-12-21T09:06:01.000Z ERROR [api] login failed pass\u0000word=hunter2 from 10.9.8.7\n';
    assert.ok(m(content).includes('hunter2'));
    const result = await triage({ files: [{ name: 'a.log', content }] }, { model: createStandInModel(), defaultYear: 2026 });
    const text = JSON.stringify(result);
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('10.9.8.7'));
    assert.deepEqual(result.guardrails?.masked, { secrets: 1, emails: 0, ips: 1 });
  });

  test('unclosed quoted values are still masked', () => {
    assert.equal(m('{"password": "hunter2'), '{"password": "[SECRET_1]');
    assert.equal(m('{"password": "[SECRET_1]'), '{"password": "[SECRET_1]');
  });
});
