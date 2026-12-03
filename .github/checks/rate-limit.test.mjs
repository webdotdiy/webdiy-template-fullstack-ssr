// The rate-limit file, checked on the template's own src/server/rate-limit.ts.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// The file's own rules run in Node with `cloudflare:workers` and `@neondatabase/serverless` stubbed. Its SQL runs
// on a real Postgres: the check makes a throwaway cluster (initdb, a Unix socket only, no TCP port), applies
// RATE_LIMIT_TABLE_SQL as the owner, and sends RATE_LIMIT_HIT_SQL as `app_rw` with psql's \bind, exactly the text
// and parameters the file sends. Postgres is found through RATE_LIMIT_PG_BIN, Homebrew's postgresql@17 or @16, or
// PATH; without one the database tests are skipped (and say so), unless RATE_LIMIT_REQUIRE_PG=1, which a gate that
// must prove the counts sets: then a missing Postgres fails the run.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SECRET = 'check-secret-check-secret-check-secret';

// The stubs read what the test sets here.
globalThis.__rateLimitCheck = { env: {}, query: null };

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') {
      return {
        url: 'data:text/javascript,export const env = new Proxy({}, { get: (_, name) => globalThis.__rateLimitCheck.env[name] }); export default {};',
        shortCircuit: true,
      };
    }

    if (specifier === '@neondatabase/serverless') {
      return {
        url: 'data:text/javascript,export function neon(url) { const sql = () => { throw new Error("tagged template not used"); }; sql.query = (text, params) => globalThis.__rateLimitCheck.query(url, text, params); return sql; }',
        shortCircuit: true,
      };
    }

    return next(specifier, context);
  },
});

async function loadRateLimit() {
  const { default: ts } = await import(
    pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href
  );
  const out = ts.transpileModule(
    fs.readFileSync(path.join(ROOT, 'src/server/rate-limit.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  );

  return import(`data:text/javascript;base64,${Buffer.from(out.outputText).toString('base64')}`);
}

const rl = await loadRateLimit();

const from = (ip, extra = {}) =>
  new Request('https://check.example/api/contact', {
    method: 'POST',
    headers: ip === null ? extra : { 'cf-connecting-ip': ip, ...extra },
  });

/** Runs fn with console.error recorded; returns what it logged. */
async function logged(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.map(String).join(' '));

  try {
    return { value: await fn(), lines };
  } finally {
    console.error = original;
  }
}

describe('the rules that need no database', () => {
  test('a window is a whole number of seconds, minutes, hours or days, at most 7 days', () => {
    assert.equal(rl.windowSeconds('10s'), 10);
    assert.equal(rl.windowSeconds('1m'), 60);
    assert.equal(rl.windowSeconds('15m'), 900);
    assert.equal(rl.windowSeconds('1h'), 3600);
    assert.equal(rl.windowSeconds('1d'), 86400);
    assert.equal(rl.windowSeconds('7d'), 7 * 86400);

    for (const bad of ['0m', '1w', '90', ' 1m', '1m ', '8d', '1.5m', '-1m', '01m', '', '169h']) {
      assert.throws(() => rl.windowSeconds(bad), /per must be a window/, bad);
    }
  });

  test('a bad name or max is refused before anything is counted', async () => {
    globalThis.__rateLimitCheck.env = {};

    for (const name of ['Contact', 'con tact', '', '-x', 'a'.repeat(64), 'x/y']) {
      await assert.rejects(
        rl.checkLimit(from('192.0.2.1'), { name, max: 1, per: '1m' }),
        /name must be/,
      );
    }

    for (const max of [0, -1, 1.5, 1_000_001, NaN]) {
      await assert.rejects(
        rl.checkLimit(from('192.0.2.1'), { name: 'x', max, per: '1m' }),
        /max must be/,
      );
    }
  });

  test("the address is CF-Connecting-IP's, IPv6 by its /64, and nothing a visitor writes", () => {
    const key = (ip, extra) => rl.addressKey(from(ip, extra));

    assert.equal(key('203.0.113.7'), 'v4:203.0.113.7');
    assert.equal(key('::ffff:203.0.113.7'), 'v4:203.0.113.7');
    assert.equal(key('2001:db8:a:b:c:d:e:f'), 'v6:2001:db8:a:b::/64');
    assert.equal(key('2001:0DB8:000a:000b:1::1'), 'v6:2001:db8:a:b::/64');
    assert.equal(key('2001:db8::1'), 'v6:2001:db8:0:0::/64');
    assert.equal(key('::1'), 'v6:0:0:0:0::/64');
    assert.equal(key('fe80::1%en0'), 'v6:fe80:0:0:0::/64');
    assert.equal(key('2001:db8:a:b:ffff::9'), key('2001:db8:a:b:1:2:3:4'), 'one /64 is one key');
    assert.notEqual(key('2001:db8:a:b::1'), key('2001:db8:a:c::1'));

    for (const bad of [
      '',
      'garbage',
      '203.0.113.256',
      '1::2::3',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3',
      ':::',
    ]) {
      assert.equal(key(bad), 'unknown', bad);
    }

    assert.equal(
      key(null, { 'x-forwarded-for': '198.51.100.9' }),
      'unknown',
      'X-Forwarded-For is never read',
    );
    assert.equal(
      key('203.0.113.7', { 'x-forwarded-for': '198.51.100.9', 'x-real-ip': '198.51.100.9' }),
      'v4:203.0.113.7',
    );
  });

  test('a key is a keyed hash: the same parts give the same hash, any other part or secret another', async () => {
    const hash = (secret, parts) => rl.keyHash(secret, parts);
    const base = await hash(SECRET, ['contact', 'ip', 'v4:203.0.113.7']);

    assert.match(base, /^[0-9a-f]{64}$/);
    assert.equal(await hash(SECRET, ['contact', 'ip', 'v4:203.0.113.7']), base);
    assert.notEqual(await hash(SECRET, ['signup', 'ip', 'v4:203.0.113.7']), base);
    assert.notEqual(await hash(SECRET, ['contact', 'user', 'v4:203.0.113.7']), base);
    assert.notEqual(await hash(SECRET, ['contact', 'ip', 'v4:203.0.113.8']), base);
    assert.notEqual(await hash(`${SECRET}x`, ['contact', 'ip', 'v4:203.0.113.7']), base);
    assert.notEqual(
      await hash(SECRET, ['contact\nip', 'v4:203.0.113.7']),
      base,
      'the parts are joined unambiguously',
    );
    // Back to the first secret after another: the cached key follows the secret.
    assert.equal(await hash(SECRET, ['contact', 'ip', 'v4:203.0.113.7']), base);
  });

  test('a wait is said in seconds, minutes, hours or days, never shorter than it is', () => {
    const said = {
      1: '1 second',
      2: '2 seconds',
      90: '90 seconds',
      91: '2 minutes',
      120: '2 minutes',
      5400: '90 minutes',
      5401: '2 hours',
      86400: '24 hours',
      172800: '48 hours',
      172801: '3 days',
      604800: '7 days',
    };

    for (const [seconds, words] of Object.entries(said)) {
      assert.equal(rl.retryAfterWords(Number(seconds)), words, seconds);
    }

    assert.equal(
      rl.RATE_LIMIT_WORDS_DRAFT.over(86400),
      'Too many requests. Try again in 24 hours.',
    );
    assert.equal(rl.RATE_LIMIT_WORDS_DRAFT.over(1), 'Too many requests. Try again in 1 second.');
  });

  test('a limit counts in a row of its own name, window and max', () => {
    assert.equal(rl.limitBucket('contact', 60, 5), 'contact:60:5');
    assert.notEqual(rl.limitBucket('contact', 60, 5), rl.limitBucket('contact', 3600, 5));
    assert.notEqual(rl.limitBucket('contact', 60, 5), rl.limitBucket('contact', 60, 20));
  });

  // @webdiy/app's app.limits pins these same four (packages/app/test/limits.spec.ts in the templates repository),
  // so an app keeps its counts when it moves from this file to the SDK: change both or neither.
  test("the table, the statement, a key and a check's parameters are the ones @webdiy/app's limits use", async () => {
    const { createHash } = await import('node:crypto');
    const sha256 = (text) => createHash('sha256').update(text).digest('hex');

    assert.equal(
      sha256(rl.RATE_LIMIT_TABLE_SQL),
      '9c494c6d414e7cd99d83e24ec32b3af656e5c80ab3148ecc1ef262bd120f6086',
    );
    assert.equal(
      sha256(rl.RATE_LIMIT_HIT_SQL),
      'a5c66941d3029771d079e1aaf8b42d329c24364dfcd8adca2c4061660f55a9bf',
    );
    assert.equal(
      await rl.keyHash(SECRET, ['contact', 'ip', 'v4:203.0.113.7']),
      '6c2fc9e849fa2ace2e1221cb8ab83fa608a556c779bf3853cb04beb803119a16',
    );

    // What one check sends with the statement: the bucket, the keys' hashes, the window and max.
    let sent = null;
    globalThis.__rateLimitCheck.env = {
      DATABASE_URL: 'postgres://check',
      NEON_AUTH_COOKIE_SECRET: SECRET,
    };
    globalThis.__rateLimitCheck.query = (_url, _text, params) => {
      sent = params;
      return [{ result: { counted: [1], retryAfter: 60 } }];
    };
    await rl.checkLimit(from('203.0.113.7'), { name: 'contact', max: 5, per: '1m' });
    assert.equal(sent[0], 'contact:60:5');
    assert.equal(
      sha256(JSON.stringify(sent)),
      '9614633ae11d9d6b6768a49df56dc7775c7aade328f56d7f114d87430d6be796',
    );
  });

  test('without a database a check lets the request through, or refuses it with 503 when asked to, and logs once', async () => {
    globalThis.__rateLimitCheck.env = {};
    globalThis.__rateLimitCheck.query = () => assert.fail('no query without a database');
    const options = { name: 'contact', max: 1, per: '1m' };

    const first = await logged(() => rl.checkLimit(from('192.0.2.1'), options));
    assert.deepEqual(first.value, { ok: true, counted: false });
    assert.equal(first.lines.length, 1);
    assert.match(first.lines[0], /database isn't turned on/);

    const again = await logged(() => rl.checkLimit(from('192.0.2.1'), options));
    assert.deepEqual(again.lines, [], 'logged once per server instance');

    globalThis.__rateLimitCheck.env = { DATABASE_URL: 'postgres://check' };
    assert.deepEqual(
      (await logged(() => rl.checkLimit(from('192.0.2.1'), options))).value,
      { ok: true, counted: false },
      'no secret to hash with: not counted',
    );

    const refused = await rl.limit(
      { req: { raw: from('192.0.2.1') } },
      { ...options, whenUnavailable: 'refuse' },
    );
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('retry-after'), '30');
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await refused.json(), { error: rl.RATE_LIMIT_WORDS_DRAFT.unavailable });
    assert.equal(await rl.limit({ req: { raw: from('192.0.2.1') } }, options), null);
  });
});

/** The Postgres binaries' folder, or null. */
function findPostgres() {
  const candidates = [
    process.env.RATE_LIMIT_PG_BIN,
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/usr/local/opt/postgresql@17/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'psql'))) {
      return dir;
    }
  }

  const which = spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' });

  return which.status === 0 ? path.dirname(which.stdout.trim()) : null;
}

const PG_BIN = findPostgres();
const PG_REQUIRED = process.env.RATE_LIMIT_REQUIRE_PG === '1';

describe(
  'the counts, on a real Postgres',
  { skip: PG_BIN || PG_REQUIRED ? false : 'no Postgres found (set RATE_LIMIT_PG_BIN)' },
  () => {
    let dataDir;
    let socketDir;
    let started = false;

    /** Runs `script` through psql as the cluster's superuser; resolves to its output lines. */
    function psql(script) {
      return new Promise((resolve, reject) => {
        const child = spawn(
          path.join(PG_BIN, 'psql'),
          [
            '-X',
            '-q',
            '-A',
            '-t',
            '-v',
            'ON_ERROR_STOP=1',
            '-h',
            socketDir,
            '-U',
            'postgres',
            '-d',
            'postgres',
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => {
          if (code === 0) {
            resolve(out.split('\n').filter(Boolean));
          } else {
            const sqlstate = /ERROR:\s+([0-9A-Z]{5})/.exec(err)?.[1];
            reject(
              Object.assign(new Error(err.trim() || `psql exited ${code}`), { code: sqlstate }),
            );
          }
        });
        child.stdin.end(`\\set VERBOSITY sqlstate\n${script}\n`);
      });
    }

    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

    /** The file's query, run as `app_rw` exactly as the file sends it. */
    async function asAppRw(_url, text, params) {
      const bound = params.map((p) => quote(Array.isArray(p) ? `{${p.join(',')}}` : p)).join(' ');
      const lines = await psql(`set role app_rw;\n${text}\n\\bind ${bound}\n\\g`);

      return lines.map((line) => ({ result: JSON.parse(line) }));
    }

    before(() => {
      assert.ok(PG_BIN, 'RATE_LIMIT_REQUIRE_PG=1 and no Postgres found (set RATE_LIMIT_PG_BIN)');
      // A Unix socket's path is short (about 100 bytes): the socket folder goes under /tmp when TMPDIR is long.
      const base = os.tmpdir().length > 60 ? '/tmp' : os.tmpdir();
      socketDir = fs.mkdtempSync(path.join(base, 'rl-'));
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limit-pg-'));
      const init = spawnSync(
        path.join(PG_BIN, 'initdb'),
        ['-D', dataDir, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'],
        { encoding: 'utf8' },
      );
      assert.equal(init.status, 0, init.stderr);
      const start = spawnSync(
        path.join(PG_BIN, 'pg_ctl'),
        [
          '-D',
          dataDir,
          '-w',
          '-l',
          path.join(dataDir, 'server.log'),
          '-o',
          `-c listen_addresses='' -k ${socketDir} -F`,
          'start',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(
        start.status,
        0,
        `${start.stderr}${fs.existsSync(path.join(dataDir, 'server.log')) ? fs.readFileSync(path.join(dataDir, 'server.log'), 'utf8') : ''}`,
      );
      started = true;
      globalThis.__rateLimitCheck.env = {
        DATABASE_URL: 'postgres://app_rw@check/neondb',
        NEON_AUTH_COOKIE_SECRET: SECRET,
      };
      globalThis.__rateLimitCheck.query = asAppRw;
    });

    after(() => {
      if (started) {
        spawnSync(path.join(PG_BIN, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', 'stop'], {
          encoding: 'utf8',
        });
      }

      for (const dir of [dataDir, socketDir]) {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('before the table exists a check is not counted, says so in the log, and refuses on request', async () => {
      await psql(
        [
          'create role app_rw nologin;',
          'create role authenticated nologin;',
          'grant usage on schema public to app_rw, authenticated;',
          // What WebDIY's provisioning and the Data API give: every table the owner makes in public, to both.
          'alter default privileges in schema public grant select, insert, update, delete on tables to app_rw, authenticated;',
        ].join('\n'),
      );
      const options = { name: 'early', max: 2, per: '1m' };
      const { value, lines } = await logged(() => rl.checkLimit(from('192.0.2.1'), options));

      assert.deepEqual(value, { ok: true, counted: false });
      assert.equal(lines.length, 1);
      assert.match(lines[0], /rate_limit_hits table is missing\. Apply RATE_LIMIT_TABLE_SQL/);

      const refused = await rl.checkLimit(from('192.0.2.1'), {
        ...options,
        whenUnavailable: 'refuse',
      });
      assert.deepEqual(refused, { ok: false, reason: 'unavailable', retryAfter: 30 });
    });

    test('RATE_LIMIT_TABLE_SQL applies as one migration', async () => {
      await psql(`begin;\n${rl.RATE_LIMIT_TABLE_SQL}\ncommit;`);
      const [rls] = await psql(
        "select relrowsecurity from pg_class where relname = 'rate_limit_hits';",
      );
      assert.equal(rls, 't', 'row-level security is on');
    });

    // A window that turns over between two checks would start the count again: wait out the minute's last seconds.
    async function awayFromMinuteEdge() {
      const left = 60_000 - (Date.now() % 60_000);

      if (left < 5_000) {
        await new Promise((resolve) => setTimeout(resolve, left + 500));
      }
    }

    test('at most max a window per address; the next is refused with how long is left', async () => {
      await awayFromMinuteEdge();
      const options = { name: 'contact', max: 3, per: '1m' };
      const seen = [];

      for (let i = 0; i < 3; i += 1) {
        seen.push(await rl.checkLimit(from('203.0.113.7'), options));
      }

      assert.deepEqual(seen, [
        { ok: true, counted: true, remaining: 2 },
        { ok: true, counted: true, remaining: 1 },
        { ok: true, counted: true, remaining: 0 },
      ]);

      for (let i = 0; i < 2; i += 1) {
        const over = await rl.checkLimit(from('203.0.113.7'), options);
        assert.equal(over.ok, false);
        assert.equal(over.reason, 'over');
        assert.ok(over.retryAfter >= 1 && over.retryAfter <= 60, String(over.retryAfter));
      }

      const answer = await rl.limit({ req: { raw: from('203.0.113.7') } }, options);
      assert.equal(answer.status, 429);
      const retryAfter = Number(answer.headers.get('retry-after'));
      assert.ok(retryAfter >= 1 && retryAfter <= 60);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await answer.json(), { error: rl.RATE_LIMIT_WORDS_DRAFT.over(retryAfter) });

      assert.equal(
        (await rl.checkLimit(from('203.0.113.8'), options)).ok,
        true,
        'another address has its own count',
      );
      assert.equal(
        (await rl.checkLimit(from('203.0.113.7'), { ...options, name: 'signup' })).ok,
        true,
        'another name too',
      );

      const [hits] = await psql(
        "select max(hits) from rate_limit_hits where bucket = 'contact:60:3';",
      );
      assert.equal(Number(hits), 4, 'a key over max is not written again (it stops at max + 1)');
    });

    test("a signed-in caller is counted by their id, wherever they are; 'ip+user' refuses when either is over", async () => {
      await awayFromMinuteEdge();
      const options = { name: 'invite', max: 2, per: '1m' };

      assert.equal(
        (await rl.checkLimit(from('198.51.100.1'), { ...options, userId: 'user-a' })).ok,
        true,
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.2'), { ...options, userId: 'user-a' })).ok,
        true,
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.3'), { ...options, userId: 'user-a' })).ok,
        false,
        'a new address is no way round it',
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.1'), { ...options, userId: 'user-b' })).ok,
        true,
        'another person on the same address',
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.1'), options)).ok,
        true,
        'signed out, the address has its own count',
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.1'), { ...options, userId: '' })).ok,
        true,
        'an empty id is signed out',
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.1'), { ...options, userId: null })).ok,
        false,
      );

      const both = { name: 'both', max: 1, per: '1m', by: 'ip+user' };
      assert.equal(
        (await rl.checkLimit(from('198.51.100.9'), { ...both, userId: 'user-c' })).ok,
        true,
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.9'), { ...both, userId: 'user-d' })).ok,
        false,
        'the address is over',
      );
      assert.equal(
        (await rl.checkLimit(from('198.51.100.10'), { ...both, userId: 'user-c' })).ok,
        false,
        'the person is over',
      );
    });

    test('checks at once are counted exactly: 20 together at max 5 let exactly 5 through', async () => {
      await awayFromMinuteEdge();
      const options = { name: 'burst', max: 5, per: '1m' };
      const results = await Promise.all(
        Array.from({ length: 20 }, () => rl.checkLimit(from('192.0.2.50'), options)),
      );

      assert.equal(results.filter((r) => r.ok).length, 5);
      assert.deepEqual(
        results
          .filter((r) => r.ok)
          .map((r) => r.remaining)
          .sort(),
        [0, 1, 2, 3, 4],
      );
    });

    test('two limits on one name count apart, even when their windows start together', async () => {
      await awayFromMinuteEdge();
      const minute = { name: 'layered', max: 2, per: '1m' };
      const hour = { name: 'layered', max: 3, per: '1h' };
      const ok = async (options) => (await rl.checkLimit(from('192.0.2.80'), options)).ok;

      assert.equal(await ok(minute), true);
      assert.equal(await ok(hour), true);
      assert.equal(await ok(minute), true);
      assert.equal(await ok(hour), true);
      assert.equal(await ok(minute), false, "the minute's third is refused, counting only its own");
      assert.equal(
        await ok(hour),
        true,
        "the hour's third goes through: the minute's calls are not its",
      );
      assert.equal(await ok(hour), false);

      const rows = await psql(
        "select bucket || ' ' || hits || ' ' || extract(epoch from expires_at - window_start)::int from rate_limit_hits where bucket like 'layered:%' order by bucket;",
      );
      assert.deepEqual(rows, ['layered:3600:3 4 3600', 'layered:60:2 3 60']);
    });

    test('a new window starts the count again', async () => {
      await awayFromMinuteEdge();
      const options = { name: 'window', max: 1, per: '1m' };

      assert.equal((await rl.checkLimit(from('192.0.2.60'), options)).ok, true);
      assert.equal((await rl.checkLimit(from('192.0.2.60'), options)).ok, false);
      // The stored window moved a minute back, as if a minute had passed.
      await psql(
        "update rate_limit_hits set window_start = window_start - interval '1 minute', expires_at = expires_at - interval '1 minute' where bucket = 'window:60:1';",
      );
      assert.equal((await rl.checkLimit(from('192.0.2.60'), options)).ok, true);
    });

    test('each check deletes up to 20 expired rows, and never a current one', async () => {
      await psql(
        [
          "insert into rate_limit_hits select 'old', 'k' || i, now() - interval '2 hours', 1, now() - interval '1 hour' from generate_series(1, 25) i;",
          "insert into rate_limit_hits select 'live', 'k' || i, now(), 1, now() + interval '1 hour' from generate_series(1, 5) i;",
        ].join('\n'),
      );
      const count = async (bucket) =>
        Number((await psql(`select count(*) from rate_limit_hits where bucket = '${bucket}';`))[0]);

      await rl.checkLimit(from('192.0.2.70'), { name: 'sweep', max: 10, per: '1m' });
      assert.equal(await count('old'), 5);
      await rl.checkLimit(from('192.0.2.70'), { name: 'sweep', max: 10, per: '1m' });
      assert.equal(await count('old'), 0);
      assert.equal(await count('live'), 5);
    });

    test('no address or id is stored, and the Data API role can neither read nor change a count', async () => {
      const stored = (await psql('select bucket || key_hash from rate_limit_hits;')).join('\n');
      assert.ok(stored.length > 0);

      for (const plain of ['203.0.113.7', '198.51.100.1', 'user-a', 'v4:', 'v6:']) {
        assert.ok(!stored.includes(plain), plain);
      }

      const [seen] = await psql('set role authenticated;\nselect count(*) from rate_limit_hits;');
      assert.equal(seen, '0', 'a signed-in visitor sees no row');
      const [deleted] = await psql(
        'set role authenticated;\nwith gone as (delete from rate_limit_hits returning 1) select count(*) from gone;',
      );
      assert.equal(deleted, '0', 'and deletes none');
      await assert.rejects(
        psql(
          "set role authenticated;\ninsert into rate_limit_hits values ('contact', 'x', now(), 0, now() + interval '1 hour');",
        ),
        (err) => err.code === '42501',
        'and writes none',
      );
    });
  },
);
