import { env } from 'cloudflare:workers';
import { neon } from '@neondatabase/serverless';

/*
 * Rate limits for a form or a route: at most `max` requests per window, per
 * visitor, counted in the app's own database. Everything you need is here;
 * there is no need to read the packages in node_modules.
 *
 * In a Hono route, after the sign-in check (a signed-in caller is counted by
 * their id, everyone else by their address):
 *   const refused = await limit(c, { name: 'contact', max: 5, per: '1m', userId: user?.sub });
 *   if (refused) return refused;
 * `refused` is a 429 answer with Retry-After, or null when the request may go
 * on. In a page's action, read the result instead:
 *   const result = await checkLimit(request, { name: 'contact', max: 5, per: '1m' });
 *   if (!result.ok) return { error: `Too many tries. Try again in ${retryAfterWords(result.retryAfter)}.` };
 *
 * Options:
 *   - name: one per form or route (lower-case letters, digits, - and _).
 *     Two limits on one form (5 a minute and 20 an hour) may share a name:
 *     each window and max keeps its own count.
 *   - max and per: `per` is a window such as '10s', '1m', '1h' or '1d'.
 *     Windows are fixed (a new one starts on the minute, the hour, the day).
 *   - userId: the signed-in caller's id, `user.sub`. With it the count is
 *     theirs, wherever they are; without it, the visitor's address's
 *     (an IPv6 address by its /64). by: 'ip+user' counts both and refuses
 *     when either is over.
 *   - whenUnavailable: what happens when the count can't be made (no
 *     database yet, the table missing, the database down). 'allow' (the
 *     default) lets the request through: right for a contact or sign-up form.
 *     'refuse' answers 503: right for a route that costs money on each call
 *     (an AI call, an email, a payment).
 *
 * Limit what someone can repeat to cause harm or cost: sign-ups, contact
 * forms, invitations, password resets, searches that call a paid API. Never
 * limit plain page views or reads: each check is a database write.
 *
 * Before the first use, the table must exist: apply RATE_LIMIT_TABLE_SQL
 * below as one migration with applyMigration (name it
 * create_rate_limit_hits). Until then every check counts as unavailable, and
 * the server log says the table is missing. Row-Level Security is on with a
 * policy for `app_rw` only, so signed-in visitors can't read or reset their
 * counts through the Data API. Outside WebDIY, write the role your
 * DATABASE_URL connects as in place of app_rw.
 *
 * Addresses are never stored: each key is a keyed hash (made with
 * NEON_AUTH_COOKIE_SECRET). Old windows are deleted a few at a time by later
 * checks. Inside the preview every visitor may count as one address.
 */

export const RATE_LIMIT_TABLE_SQL = [
  'create table rate_limit_hits (',
  '  bucket text not null,',
  '  key_hash text not null,',
  '  window_start timestamptz not null,',
  '  hits integer not null,',
  '  expires_at timestamptz not null,',
  '  primary key (bucket, key_hash, window_start)',
  ');',
  'create index rate_limit_hits_expires_at on rate_limit_hits (expires_at);',
  'alter table rate_limit_hits enable row level security;',
  'create policy rate_limit_server on rate_limit_hits to app_rw using (true) with check (true);',
].join('\n');

/*
 * One statement per check: it deletes up to 20 expired rows, counts this
 * request in each of its keys' current windows (a key already over `max`
 * isn't written again), and says how long the window has left. $1 the
 * bucket (limitBucket), $2 the keys' hashes, $3 the window in seconds, $4 max.
 */
export const RATE_LIMIT_HIT_SQL = [
  'with win as (',
  '  select to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int) as start',
  '), swept as (',
  '  delete from rate_limit_hits where ctid = any (array(',
  '    select ctid from rate_limit_hits where expires_at < now() limit 20 for update skip locked))',
  '), hit as (',
  '  insert into rate_limit_hits as h (bucket, key_hash, window_start, hits, expires_at)',
  '  select $1::text, k, win.start, 1, win.start + make_interval(secs => $3::int)',
  '  from win, unnest($2::text[]) as k',
  '  on conflict (bucket, key_hash, window_start)',
  '  do update set hits = h.hits + 1 where h.hits <= $4::int',
  '  returning h.hits',
  ')',
  "select json_build_object('counted', (select coalesce(json_agg(hits), '[]'::json) from hit),",
  "  'retryAfter', greatest(1, ceil(extract(epoch from",
  '    win.start + make_interval(secs => $3::int) - now())))::int) as result',
  'from win',
].join('\n');

export type LimitWindow = `${number}${'s' | 'm' | 'h' | 'd'}`;

export interface LimitOptions {
  name: string;
  max: number;
  per: LimitWindow;
  userId?: string | null;
  by?: 'ip' | 'user' | 'ip+user';
  whenUnavailable?: 'allow' | 'refuse';
}

export type LimitResult =
  | { ok: true; counted: true; remaining: number }
  | { ok: true; counted: false }
  | { ok: false; reason: 'over' | 'unavailable'; retryAfter: number };

/* The words a visitor reads when a limit refuses them. */
export const RATE_LIMIT_WORDS_DRAFT = {
  over: (seconds: number) => `Too many requests. Try again in ${retryAfterWords(seconds)}.`,
  unavailable: "This can't be done right now. Try again in a moment.",
  units: { second: 'second', minute: 'minute', hour: 'hour', day: 'day' },
};

/**
 * A wait in words, never shorter than the real one: seconds up to 90, then
 * minutes up to 90, then hours up to 48, then days ('2 minutes', '24 hours').
 */
export function retryAfterWords(seconds: number): string {
  const { units } = RATE_LIMIT_WORDS_DRAFT;
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

  if (seconds <= 90) {
    return count(seconds, units.second);
  }

  if (seconds <= 90 * 60) {
    return count(Math.ceil(seconds / 60), units.minute);
  }

  if (seconds <= 48 * 3600) {
    return count(Math.ceil(seconds / 3600), units.hour);
  }

  return count(Math.ceil(seconds / 86400), units.day);
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const WINDOW = /^([1-9]\d{0,5})(s|m|h|d)$/;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 } as const;
const MAX_WINDOW_SECONDS = 7 * 86400;
const UNAVAILABLE_RETRY_SECONDS = 30;
const UNDEFINED_TABLE = '42P01';

/** A window such as '1m' in seconds; throws on anything else (a code mistake, not a visitor's). */
export function windowSeconds(per: string): number {
  const match = WINDOW.exec(per);
  const seconds = match
    ? Number(match[1]) * UNIT_SECONDS[match[2] as keyof typeof UNIT_SECONDS]
    : 0;

  if (!match || seconds > MAX_WINDOW_SECONDS) {
    throw new Error(
      `rate limit: per must be a window such as '1m' or '1h', at most 7 days (got ${JSON.stringify(per)}).`,
    );
  }

  return seconds;
}

/**
 * The row a limit counts in: its name, window and max together, so two limits
 * sharing a name (5 a minute and 20 an hour) never count in one row, even
 * when their windows start at the same moment.
 */
export function limitBucket(name: string, seconds: number, max: number): string {
  return `${name}:${seconds}:${max}`;
}

function checkOptions(options: LimitOptions): number {
  if (!NAME.test(options.name)) {
    throw new Error(
      `rate limit: name must be lower-case letters, digits, - or _ (got ${JSON.stringify(options.name)}).`,
    );
  }

  if (!Number.isInteger(options.max) || options.max < 1 || options.max > 1_000_000) {
    throw new Error(
      `rate limit: max must be a whole number from 1 to 1000000 (got ${options.max}).`,
    );
  }

  return windowSeconds(options.per);
}

/**
 * The visitor's address as a counting key: an IPv4 address whole, an IPv6
 * address by its /64 (one household or phone has a whole /64), or 'unknown'.
 * Only Cloudflare's CF-Connecting-IP is read: a visitor can write any
 * X-Forwarded-For.
 */
export function addressKey(request: Request): string {
  const raw = (request.headers.get('cf-connecting-ip') ?? '').trim();
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(raw);

  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((p) => p <= 255) ? `v4:${parts.join('.')}` : 'unknown';
  }

  const v6 = ipv6Groups(raw.replace(/%.*$/, ''));

  return v6 ? `v6:${v6.slice(0, 4).join(':')}::/64` : 'unknown';
}

function ipv6Groups(text: string): string[] | null {
  if (!/^[0-9a-f:]{2,39}$/i.test(text) || (text.match(/::/g) ?? []).length > 1) {
    return null;
  }

  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;

  if (tail === null ? missing !== 0 : missing < 1) {
    return null;
  }

  const groups = [...left, ...Array<string>(tail === null ? 0 : missing).fill('0'), ...right];

  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))
    ? groups.map((g) => parseInt(g, 16).toString(16))
    : null;
}

let hashKey: { secret: string; key: Promise<CryptoKey> } | null = null;

/** HMAC-SHA-256 of the parts as a JSON list, under a key derived from the secret for this use alone, as hex. */
export async function keyHash(secret: string, parts: string[]): Promise<string> {
  if (hashKey?.secret !== secret) {
    hashKey = { secret, key: deriveKey(secret) };
  }

  const signature = await crypto.subtle.sign(
    'HMAC',
    await hashKey.key,
    new TextEncoder().encode(JSON.stringify(parts)),
  );

  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: new TextEncoder().encode('app rate-limit keys'),
    },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

function binding(name: string): string | null {
  const value = (env as Record<string, unknown>)[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const warned = new Set<string>();

/* Each cause is logged once per server instance, so a flood doesn't flood the log. */
function warnOnce(cause: string, message: string, err?: unknown): void {
  if (!warned.has(cause)) {
    warned.add(cause);
    console.error(`[rate-limit] ${message}`, ...(err === undefined ? [] : [err]));
  }
}

function unavailable(options: LimitOptions): LimitResult {
  return options.whenUnavailable === 'refuse'
    ? { ok: false, reason: 'unavailable', retryAfter: UNAVAILABLE_RETRY_SECONDS }
    : { ok: true, counted: false };
}

/** Counts this request against the limit and says whether it may go on. */
export async function checkLimit(request: Request, options: LimitOptions): Promise<LimitResult> {
  const seconds = checkOptions(options);
  const userId =
    typeof options.userId === 'string' && options.userId.length > 0 ? options.userId : null;
  const by = options.by ?? (userId ? 'user' : 'ip');
  const keys: string[][] = [];

  if (userId && (by === 'user' || by === 'ip+user')) {
    keys.push([options.name, 'user', userId]);
  }

  if (!userId || by === 'ip' || by === 'ip+user') {
    keys.push([options.name, 'ip', addressKey(request)]);
  }

  const url = binding('DATABASE_URL');
  const secret = binding('NEON_AUTH_COOKIE_SECRET');

  if (!url || !secret) {
    warnOnce(
      'no-database',
      "limits aren't counted: the project's database isn't turned on (DATABASE_URL and NEON_AUTH_COOKIE_SECRET are not set).",
    );
    return unavailable(options);
  }

  try {
    const hashes = await Promise.all(keys.map((parts) => keyHash(secret, parts)));
    const sql = neon(url);
    const rows = (await sql.query(RATE_LIMIT_HIT_SQL, [
      limitBucket(options.name, seconds, options.max),
      hashes,
      seconds,
      options.max,
    ])) as {
      result: { counted: number[]; retryAfter: number };
    }[];
    const { counted, retryAfter } = rows[0].result;
    const over = counted.length < hashes.length || counted.some((hits) => hits > options.max);

    return over
      ? { ok: false, reason: 'over', retryAfter }
      : { ok: true, counted: true, remaining: options.max - Math.max(...counted) };
  } catch (err) {
    if ((err as { code?: unknown })?.code === UNDEFINED_TABLE) {
      warnOnce(
        'no-table',
        "limits aren't counted: the rate_limit_hits table is missing. Apply RATE_LIMIT_TABLE_SQL from src/server/rate-limit.ts with applyMigration.",
      );
    } else {
      warnOnce('error', "limits aren't counted: the database refused the count.", err);
    }

    return unavailable(options);
  }
}

/** checkLimit for a Hono route: a 429 (or 503) answer to return, or null to go on. */
export async function limit(
  c: { req: { raw: Request } },
  options: LimitOptions,
): Promise<Response | null> {
  const result = await checkLimit(c.req.raw, options);

  if (result.ok) {
    return null;
  }

  return Response.json(
    {
      error:
        result.reason === 'over'
          ? RATE_LIMIT_WORDS_DRAFT.over(result.retryAfter)
          : RATE_LIMIT_WORDS_DRAFT.unavailable,
    },
    {
      status: result.reason === 'over' ? 429 : 503,
      headers: { 'Retry-After': String(result.retryAfter), 'Cache-Control': 'no-store' },
    },
  );
}
