// Manuqon backend: accounts, saved estimates and saved masters on Cloudflare Workers + D1.
// No third-party services and no npm packages. Passwords use PBKDF2-SHA256 (WebCrypto).

const SESSION_DAYS = 30;
const PBKDF2_ITER = 100000;            // Workers' WebCrypto maximum
const MAX_ESTIMATES = 200;
const MAX_ESTIMATE_BYTES = 400000;
const MAX_MASTERS_BYTES = 300000;
const COOKIE = 'mq_session';

const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}
const fail = (status, error) => json({ error }, status);

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const randHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));
async function sha256(s) { return toHex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: PBKDF2_ITER }, key, 256));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// 16-character recovery code from an unambiguous alphabet, shown to the user once (e.g. K7QD-M3XP-8TWA-R2HN)
function makeRecoveryCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return chars.match(/.{4}/g).join('-');
}
const normRecovery = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function getCookie(req, name) {
  const c = req.headers.get('cookie') || '';
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function sessionCookie(token, maxAge) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function readBody(req, limit) {
  const text = await req.text();
  if (text.length > limit) throw new HttpError(413, 'That data is too large to save.');
  try { return text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'Invalid request.'); }
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function tooManyAttempts(env, key, max, windowSec) {
  const since = now() - windowSec;
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM attempts WHERE k = ? AND ts > ?').bind(key, since).first();
  return (r?.n || 0) >= max;
}
async function noteAttempt(env, key) {
  await env.DB.prepare('INSERT INTO attempts (k, ts) VALUES (?, ?)').bind(key, now()).run();
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM attempts WHERE ts < ?').bind(now() - 86400).run();
}

async function createSession(env, userId) {
  const token = randHex(32);
  const t = now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)')
    .bind(await sha256(token), userId, t + SESSION_DAYS * 86400, t).run();
  return token;
}
async function getUser(req, env) {
  const token = getCookie(req, COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.plan, u.plan_until, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  ).bind(await sha256(token)).first();
  if (!row || row.expires_at < now()) return null;
  const plan = row.plan !== 'free' && row.plan_until && row.plan_until < now() ? 'free' : row.plan;
  return { id: row.id, email: row.email, plan };
}
const publicUser = (u) => ({ email: u.email, plan: u.plan });

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function validCreds(email, password) {
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email.trim())) return 'Enter a valid email address.';
  if (typeof password !== 'string' || password.length < 8) return 'Use a password with at least 8 characters.';
  if (password.length > 128) return 'Password is too long (maximum 128 characters).';
  return null;
}
const clip = (v, n) => String(v ?? '').slice(0, n);

// Tables are created automatically on the first request, so no separate database setup step is needed.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users ( id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, recovery_hash TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free', plan_until INTEGER, created_at INTEGER NOT NULL )`,
  `CREATE TABLE IF NOT EXISTS sessions ( token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL )`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS estimates ( id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, part_name TEXT NOT NULL DEFAULT 'Unnamed part', part_no TEXT NOT NULL DEFAULT '', process_family TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '{}', data TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL )`,
  `CREATE INDEX IF NOT EXISTS estimates_user ON estimates(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS masters ( user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, updated_at INTEGER NOT NULL )`,
  `CREATE TABLE IF NOT EXISTS attempts ( k TEXT NOT NULL, ts INTEGER NOT NULL )`,
  `CREATE INDEX IF NOT EXISTS attempts_k ON attempts(k, ts)`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

async function handle(req, env) {
  await ensureSchema(env);
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method;

  if (method !== 'GET' && method !== 'HEAD') {
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) return fail(403, 'Blocked cross-site request.');
    if (req.headers.get('x-requested-with') !== 'manuqon') return fail(403, 'Blocked request.');
  }
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';

  // ---------- public auth endpoints ----------
  if (path === '/api/signup' && method === 'POST') {
    const { email, password } = await readBody(req, 5000);
    const bad = validCreds(email, password); if (bad) return fail(400, bad);
    const em = email.trim().toLowerCase();
    if (await tooManyAttempts(env, 'signup:' + ip, 8, 3600)) return fail(429, 'Too many sign-ups from this network. Try again later.');
    await noteAttempt(env, 'signup:' + ip);
    const exists = await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(em).first();
    if (exists) return fail(409, 'An account with this email already exists. Sign in instead.');
    const salt = randHex(16), id = crypto.randomUUID(), recovery = makeRecoveryCode();
    await env.DB.prepare('INSERT INTO users (id,email,pass_hash,pass_salt,recovery_hash,created_at) VALUES (?,?,?,?,?,?)')
      .bind(id, em, await pbkdf2(password, salt), salt, await sha256(normRecovery(recovery)), now()).run();
    const token = await createSession(env, id);
    return json({ user: { email: em, plan: 'free' }, recoveryCode: recovery }, 201, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }

  if (path === '/api/login' && method === 'POST') {
    const { email, password } = await readBody(req, 5000);
    if (typeof email !== 'string' || typeof password !== 'string') return fail(400, 'Enter your email and password.');
    const em = email.trim().toLowerCase();
    const k1 = 'login:' + em, k2 = 'loginip:' + ip;
    if ((await tooManyAttempts(env, k1, 8, 900)) || (await tooManyAttempts(env, k2, 30, 900))) return fail(429, 'Too many attempts. Wait 15 minutes and try again.');
    const u = await env.DB.prepare('SELECT id, pass_hash, pass_salt FROM users WHERE email = ?').bind(em).first();
    const hash = await pbkdf2(password, u ? u.pass_salt : '00'.repeat(16));   // same work whether or not the user exists
    if (!u || !safeEqual(hash, u.pass_hash)) { await noteAttempt(env, k1); await noteAttempt(env, k2); return fail(401, 'Incorrect email or password.'); }
    const token = await createSession(env, u.id);
    const full = await env.DB.prepare('SELECT email, plan FROM users WHERE id = ?').bind(u.id).first();
    return json({ user: { email: full.email, plan: full.plan } }, 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }

  if (path === '/api/reset' && method === 'POST') {
    const { email, recoveryCode, newPassword } = await readBody(req, 5000);
    const bad = validCreds(email, newPassword); if (bad) return fail(400, bad);
    const em = email.trim().toLowerCase();
    const k = 'reset:' + em;
    if ((await tooManyAttempts(env, k, 5, 3600)) || (await tooManyAttempts(env, 'resetip:' + ip, 20, 3600))) return fail(429, 'Too many attempts. Try again later.');
    const u = await env.DB.prepare('SELECT id, recovery_hash FROM users WHERE email = ?').bind(em).first();
    const ok = u && safeEqual(await sha256(normRecovery(recoveryCode)), u.recovery_hash);
    if (!ok) { await noteAttempt(env, k); await noteAttempt(env, 'resetip:' + ip); return fail(401, 'Email or recovery code is not correct.'); }
    const salt = randHex(16), recovery = makeRecoveryCode();
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET pass_hash=?, pass_salt=?, recovery_hash=? WHERE id=?').bind(await pbkdf2(newPassword, salt), salt, await sha256(normRecovery(recovery)), u.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
    ]);
    const token = await createSession(env, u.id);
    return json({ user: { email: em, plan: 'free' }, recoveryCode: recovery }, 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }

  if (path === '/api/me' && method === 'GET') {
    const u = await getUser(req, env);
    return u ? json({ user: publicUser(u) }) : json({ user: null });
  }
  if (path === '/api/logout' && method === 'POST') {
    const token = getCookie(req, COOKIE);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  // ---------- everything below needs a signed-in user ----------
  const user = await getUser(req, env);
  if (!user) return fail(401, 'Please sign in.');

  if (path === '/api/estimates' && method === 'GET') {
    const r = await env.DB.prepare('SELECT id, part_name, part_no, process_family, summary, created_at FROM estimates WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').bind(user.id).all();
    return json({ estimates: r.results.map((x) => ({ ...x, summary: safeParse(x.summary) })) });
  }
  if (path === '/api/estimates' && method === 'POST') {
    const b = await readBody(req, MAX_ESTIMATE_BYTES);
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM estimates WHERE user_id = ?').bind(user.id).first();
    if ((cnt?.n || 0) >= MAX_ESTIMATES) return fail(403, `Saved-estimate limit reached (${MAX_ESTIMATES}). Delete some to save more.`);
    const id = crypto.randomUUID(), t = now();
    await env.DB.prepare('INSERT INTO estimates (id,user_id,part_name,part_no,process_family,summary,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(id, user.id, clip(b.part_name, 200) || 'Unnamed part', clip(b.part_no, 100), clip(b.process_family, 40) || 'unknown',
        JSON.stringify(b.summary || {}), JSON.stringify(b.data || {}), t, t).run();
    return json({ id }, 201);
  }
  if (path === '/api/estimates' && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM estimates WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true });
  }
  const m = path.match(/^\/api\/estimates\/([0-9a-f-]{36})$/);
  if (m && method === 'GET') {
    const r = await env.DB.prepare('SELECT id, part_name, part_no, process_family, summary, data, created_at FROM estimates WHERE id = ? AND user_id = ?').bind(m[1], user.id).first();
    if (!r) return fail(404, 'Estimate not found.');
    return json({ estimate: { ...r, summary: safeParse(r.summary), data: safeParse(r.data) } });
  }
  if (m && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM estimates WHERE id = ? AND user_id = ?').bind(m[1], user.id).run();
    return json({ ok: true });
  }

  if (path === '/api/masters' && method === 'GET') {
    const r = await env.DB.prepare('SELECT data, updated_at FROM masters WHERE user_id = ?').bind(user.id).first();
    return json({ masters: r ? safeParse(r.data) : null, updated_at: r ? r.updated_at : null });
  }
  if (path === '/api/masters' && method === 'PUT') {
    const b = await readBody(req, MAX_MASTERS_BYTES);
    if (!b || typeof b.masters !== 'object' || b.masters === null) return fail(400, 'Invalid masters data.');
    await env.DB.prepare('INSERT INTO masters (user_id,data,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at')
      .bind(user.id, JSON.stringify(b.masters), now()).run();
    return json({ ok: true });
  }

  if (path === '/api/password' && method === 'POST') {
    const { oldPassword, newPassword } = await readBody(req, 5000);
    const bad = validCreds('a@b.co', newPassword); if (bad) return fail(400, bad);
    const u = await env.DB.prepare('SELECT pass_hash, pass_salt FROM users WHERE id = ?').bind(user.id).first();
    if (!safeEqual(await pbkdf2(String(oldPassword || ''), u.pass_salt), u.pass_hash)) return fail(401, 'Current password is not correct.');
    const salt = randHex(16);
    await env.DB.prepare('UPDATE users SET pass_hash=?, pass_salt=? WHERE id=?').bind(await pbkdf2(newPassword, salt), salt, user.id).run();
    return json({ ok: true });
  }

  // Delete account and every record linked to it (privacy right to erasure)
  if (path === '/api/account' && method === 'DELETE') {
    const { password } = await readBody(req, 5000);
    const u = await env.DB.prepare('SELECT pass_hash, pass_salt FROM users WHERE id = ?').bind(user.id).first();
    if (!safeEqual(await pbkdf2(String(password || ''), u.pass_salt), u.pass_hash)) return fail(401, 'Password is not correct.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM estimates WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM masters WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  // Export everything we hold about the user
  if (path === '/api/export' && method === 'GET') {
    const est = await env.DB.prepare('SELECT * FROM estimates WHERE user_id = ?').bind(user.id).all();
    const mst = await env.DB.prepare('SELECT data FROM masters WHERE user_id = ?').bind(user.id).first();
    return json({ account: { email: user.email, plan: user.plan }, estimates: est.results.map((x) => ({ ...x, summary: safeParse(x.summary), data: safeParse(x.data) })), masters: mst ? safeParse(mst.data) : null });
  }

  return fail(404, 'Not found.');
}
function safeParse(s) { try { return JSON.parse(s); } catch { return {}; } }

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      return await handle(req, env);
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      console.error('API error', e && e.stack || e);
      return fail(500, 'Something went wrong. Please try again.');
    }
  },
};
