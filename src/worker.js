// Porchlight API, a Cloudflare Worker.
// The server knows who is in which care circle and stores each circle's data
// as an encrypted blob. It never sees the key, so it can't read care details.

import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import SCHEMA from '../schema.sql';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const APPLE_JWKS = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

const ROLES = ['owner', 'caregiver', 'aide', 'viewer', 'recipient'];
const CAN_WRITE = new Set(['owner', 'caregiver', 'aide', 'recipient']);
const CAN_INVITE = new Set(['owner', 'caregiver']);
const SESSION_DAYS = 30;
const MAX_BLOB = 1_500_000; // characters of base64 ciphertext
const MAX_DOC = 1_850_000;  // one encrypted document (about 1.35 MB before encryption); D1 rows top out at 2 MB
const MAX_DOCS = 60;       // documents per circle
const COOKIE = 'pl_session';
const CONSENT_VERSION = '2026-12-04'; // bump when the consent wording changes

// ---------- small helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const now = () => Math.floor(Date.now() / 1000);
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomId = (n = 16) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const list = s => (s || '').split(',').map(x => x.trim()).filter(Boolean);
async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return b64url(new Uint8Array(d));
}
async function body(req) {
  if (!(req.headers.get('content-type') || '').includes('application/json')) throw new HttpError(415, 'Send JSON');
  try { return await req.json(); } catch { throw new HttpError(400, 'Bad JSON'); }
}
const str = (v, max, name) => {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new HttpError(400, `Invalid ${name}`);
  return v;
};

// ---------- sessions ----------
// ---------- first-run setup ----------
// The database tables and the session-signing key are created automatically
// the first time the server runs, so deploying needs no manual steps.
const SCHEMA_VERSION = '3';
let ready = null;
function ensureReady(env) {
  ready ??= (async () => {
    const v = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first().catch(() => null);
    if (v?.value === SCHEMA_VERSION) return;
    const stmts = SCHEMA.replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(Boolean);
    await env.DB.batch([...stmts.map(s => env.DB.prepare(s)),
      env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', ?)").bind(SCHEMA_VERSION)]);
  })().catch(e => { ready = null; throw e; });
  return ready;
}
let sessionKey = null;
async function secretKey(env) {
  if (env.SESSION_SECRET) {
    if (env.SESSION_SECRET.length < 32) throw new HttpError(500, 'SESSION_SECRET is too short');
    return new TextEncoder().encode(env.SESSION_SECRET);
  }
  if (!sessionKey) {
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)").bind(randomId(48)).run();
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first();
    sessionKey = new TextEncoder().encode(row.value);
  }
  return sessionKey;
}
async function issueSession(env, user, req) {
  const token = await new SignJWT({ uid: user.id })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(`${SESSION_DAYS}d`).sign(await secretKey(env));
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
  // token is also returned for the future native apps, which send it as a Bearer header
  return json({ user: publicUser(user), token }, 200, { 'set-cookie': cookie });
}
async function currentUser(req, env) {
  const auth = req.headers.get('authorization');
  const fromCookie = (req.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='));
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : fromCookie?.slice(COOKIE.length + 1);
  if (!token) throw new HttpError(401, 'Sign in first');
  let uid;
  try { ({ payload: { uid } } = await jwtVerify(token, await secretKey(env), { algorithms: ['HS256'] })); }
  catch { throw new HttpError(401, 'Session expired'); }
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  if (!user) throw new HttpError(401, 'Account not found');
  return user;
}
const publicUser = u => ({ id: u.id, provider: u.provider, email: u.email, displayName: u.display_name });

async function upsertUser(env, provider, sub, email, displayName) {
  const found = await env.DB.prepare('SELECT * FROM users WHERE provider = ? AND provider_sub = ?').bind(provider, sub).first();
  if (found) {
    if (email && email !== found.email) await env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, found.id).run();
    return { ...found, email: email || found.email };
  }
  const user = { id: crypto.randomUUID(), provider, provider_sub: sub, email: email || null, display_name: (displayName || '').slice(0, 80), created_at: now() };
  await env.DB.prepare('INSERT INTO users (id, provider, provider_sub, email, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user.id, provider, sub, user.email, user.display_name, user.created_at).run();
  return user;
}

// ---------- sign-in ----------
async function signInGoogle(req, env) {
  const { idToken } = await body(req);
  const aud = list(env.GOOGLE_CLIENT_IDS);
  if (!aud.length) throw new HttpError(503, 'Google sign-in not configured');
  let p;
  try { ({ payload: p } = await jwtVerify(str(idToken, 5000, 'token'), GOOGLE_JWKS, { issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: aud })); }
  catch { throw new HttpError(401, 'Google sign-in could not be verified'); }
  if (p.email && p.email_verified === false) throw new HttpError(401, 'Google email not verified');
  return issueSession(env, await upsertUser(env, 'google', p.sub, p.email, p.name), req);
}
async function signInApple(req, env) {
  const { idToken, name } = await body(req); // Apple only shares the name on the very first sign-in
  const aud = list(env.APPLE_CLIENT_IDS);
  if (!aud.length) throw new HttpError(503, 'Apple sign-in not configured');
  let p;
  try { ({ payload: p } = await jwtVerify(str(idToken, 5000, 'token'), APPLE_JWKS, { issuer: 'https://appleid.apple.com', audience: aud })); }
  catch { throw new HttpError(401, 'Apple sign-in could not be verified'); }
  return issueSession(env, await upsertUser(env, 'apple', p.sub, p.email, typeof name === 'string' ? name : ''), req);
}
// Email sign-in only shows once sending is set up (phase 2), or in local dev where the link is shown on screen.
const emailReady = env => env.EMAIL_SENDING === 'true' || env.ALLOW_DEV_LOGIN === 'true';
async function emailStart(req, env) {
  if (!emailReady(env)) throw new HttpError(503, "Email sign-in isn't set up yet");
  const { email } = await body(req);
  const addr = str(email, 254, 'email').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) throw new HttpError(400, 'Invalid email');
  await env.DB.prepare('DELETE FROM email_tokens WHERE expires_at < ?').bind(now()).run(); // clear old links
  const token = randomId(24);
  await env.DB.prepare('INSERT INTO email_tokens (token_hash, email, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), addr, now() + 900).run();
  const link = `${new URL(req.url).origin}/signin#email-token=${token}`;
  // Phase 2 sends this by email. Until then it is only returned in local dev.
  return json({ sent: true, ...(env.ALLOW_DEV_LOGIN === 'true' ? { devLink: link } : {}) });
}
async function emailVerify(req, env) {
  const { token } = await body(req);
  const hash = await sha256(str(token, 100, 'token'));
  const row = await env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ? RETURNING email, expires_at').bind(hash).first();
  if (!row || row.expires_at < now()) throw new HttpError(401, 'That sign-in link has expired');
  return issueSession(env, await upsertUser(env, 'email', row.email, row.email, ''), req);
}
async function signInDev(req, env) {
  if (env.ALLOW_DEV_LOGIN !== 'true') throw new HttpError(404, 'Not found');
  const { name } = await body(req);
  const n = str(name, 80, 'name');
  return issueSession(env, await upsertUser(env, 'dev', n.toLowerCase(), null, n), req);
}

// ---------- account ----------
async function getMe(user, env) {
  const { results } = await env.DB.prepare('SELECT circle_id AS id, role, display_name AS displayName FROM members WHERE user_id = ? ORDER BY joined_at, rowid').bind(user.id).all();
  const c = await env.DB.prepare("SELECT version, agreed_at FROM consents WHERE user_id = ? AND kind = 'health'").bind(user.id).first();
  return json({ user: publicUser(user), circles: results,
    consent: { health: c ? { version: c.version, agreedAt: c.agreed_at, current: c.version === CONSENT_VERSION } : null, version: CONSENT_VERSION } });
}
// Health data may only be stored after the person has agreed to it.
async function requireConsent(env, user) {
  const c = await env.DB.prepare("SELECT 1 FROM consents WHERE user_id = ? AND kind = 'health'").bind(user.id).first();
  if (!c) throw new HttpError(403, 'Please agree to how Porchlight stores health information first');
}
async function patchMe(req, user, env) {
  const { displayName, consent } = await body(req);
  if (consent !== undefined) {
    if (consent !== 'health:' + CONSENT_VERSION) throw new HttpError(400, 'Unknown consent');
    await env.DB.prepare("INSERT OR REPLACE INTO consents (user_id, kind, version, agreed_at) VALUES (?, 'health', ?, ?)").bind(user.id, CONSENT_VERSION, now()).run();
    if (displayName === undefined) return json({ ok: true });
  }
  const n = str(displayName, 80, 'name');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET display_name = ? WHERE id = ?').bind(n, user.id),
    env.DB.prepare('UPDATE members SET display_name = ? WHERE user_id = ?').bind(n, user.id),
  ]);
  return json({ ok: true });
}
// Required by Apple: people can delete their account from inside the app.
async function deleteMe(user, env) {
  const { results: owned } = await env.DB.prepare("SELECT circle_id FROM members WHERE user_id = ? AND role = 'owner'").bind(user.id).all();
  const stmts = [];
  for (const { circle_id } of owned) {
    const heir = await env.DB.prepare("SELECT user_id FROM members WHERE circle_id = ? AND user_id != ? AND role = 'caregiver' ORDER BY joined_at LIMIT 1").bind(circle_id, user.id).first();
    if (heir) stmts.push(env.DB.prepare("UPDATE members SET role = 'owner' WHERE circle_id = ? AND user_id = ?").bind(circle_id, heir.user_id));
    else stmts.push(env.DB.prepare('DELETE FROM docs WHERE circle_id = ?').bind(circle_id), env.DB.prepare('DELETE FROM circles WHERE id = ?').bind(circle_id)); // nobody left to look after it
  }
  stmts.push(env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(user.id));
  stmts.push(env.DB.prepare('DELETE FROM consents WHERE user_id = ?').bind(user.id));
  stmts.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id));
  await env.DB.batch(stmts);
  return json({ deleted: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0` });
}

// ---------- circles ----------
async function membership(env, circleId, userId) {
  const m = await env.DB.prepare('SELECT role FROM members WHERE circle_id = ? AND user_id = ?').bind(circleId, userId).first();
  if (!m) throw new HttpError(404, 'Circle not found'); // same answer as "doesn't exist", so ids can't be probed
  return m.role;
}
function blob(b) {
  return { iv: str(b.iv, 64, 'iv'), ciphertext: str(b.ciphertext, MAX_BLOB, 'ciphertext') };
}
async function createCircle(req, user, env) {
  await body(req);
  await requireConsent(env, user);
  const id = crypto.randomUUID(), t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO circles (id, created_by, created_at) VALUES (?, ?, ?)').bind(id, user.id, t),
    env.DB.prepare("INSERT INTO members (circle_id, user_id, role, display_name, joined_at) VALUES (?, ?, 'owner', ?, ?)").bind(id, user.id, user.display_name, t),
    env.DB.prepare("INSERT INTO circle_data (circle_id, version, iv, ciphertext, updated_at, updated_by) VALUES (?, 0, '', '', ?, ?)").bind(id, t, user.id), // empty until the first save
  ]);
  return json({ id, role: 'owner', version: 0 }, 201);
}
async function getCircle(id, user, env, url) {
  const role = await membership(env, id, user.id);
  const since = Number(url.searchParams.get('since') || 0);
  const data = await env.DB.prepare('SELECT version, iv, ciphertext, updated_at AS updatedAt, updated_by AS updatedBy FROM circle_data WHERE circle_id = ?').bind(id).first();
  const { results: members } = await env.DB.prepare('SELECT user_id AS userId, role, display_name AS displayName, joined_at AS joinedAt FROM members WHERE circle_id = ? ORDER BY joined_at, rowid').bind(id).all();
  // ?since=N lets the app poll cheaply: no blob when nothing has changed
  if (since && data.version === since) return json({ role, members, changed: false, version: data.version });
  return json({ role, members, changed: true, data });
}
async function saveCircle(req, id, user, env) {
  const role = await membership(env, id, user.id);
  if (!CAN_WRITE.has(role)) throw new HttpError(403, 'View-only members cannot make changes');
  const b = await body(req);
  await requireConsent(env, user);
  const { iv, ciphertext } = blob(b);
  const base = Number(b.baseVersion);
  if (!Number.isInteger(base)) throw new HttpError(400, 'baseVersion required');
  const r = await env.DB.prepare('UPDATE circle_data SET version = version + 1, iv = ?, ciphertext = ?, updated_at = ?, updated_by = ? WHERE circle_id = ? AND version = ? RETURNING version')
    .bind(iv, ciphertext, now(), user.id, id, base).first();
  if (!r) {
    // someone else saved first: send their version back so the app can merge and retry
    const cur = await env.DB.prepare('SELECT version, iv, ciphertext, updated_by AS updatedBy FROM circle_data WHERE circle_id = ?').bind(id).first();
    return json({ error: 'conflict', current: cur }, 409);
  }
  return json({ version: r.version });
}
// ---------- document vault ----------
const docId = d => { if (!/^[A-Za-z0-9_-]{8,40}$/.test(d)) throw new HttpError(400, 'Invalid document id'); return d; };
async function putDoc(req, id, d, user, env) {
  const role = await membership(env, id, user.id);
  if (!CAN_WRITE.has(role)) throw new HttpError(403, 'View-only members cannot make changes');
  await requireConsent(env, user);
  const b = await body(req);
  const iv = str(b.iv, 64, 'iv'), ct = str(b.ciphertext, MAX_DOC, 'document (it may be too large)');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM docs WHERE circle_id = ? AND id != ?').bind(id, d).first();
  if (n.n >= MAX_DOCS) throw new HttpError(400, `A care circle can hold up to ${MAX_DOCS} documents`);
  await env.DB.prepare('INSERT OR REPLACE INTO docs (circle_id, id, iv, ciphertext, size, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, d, iv, ct, ct.length, user.id, now()).run();
  return json({ ok: true, size: ct.length });
}
async function getDoc(id, d, user, env) {
  await membership(env, id, user.id);
  const r = await env.DB.prepare('SELECT iv, ciphertext FROM docs WHERE circle_id = ? AND id = ?').bind(id, d).first();
  if (!r) throw new HttpError(404, 'Document not found');
  return json(r);
}
async function delDoc(id, d, user, env) {
  const role = await membership(env, id, user.id);
  if (!CAN_WRITE.has(role)) throw new HttpError(403, 'View-only members cannot make changes');
  await env.DB.prepare('DELETE FROM docs WHERE circle_id = ? AND id = ?').bind(id, d).run();
  return json({ deleted: true });
}

async function deleteCircle(id, user, env) {
  if (await membership(env, id, user.id) !== 'owner') throw new HttpError(403, 'Only the owner can delete this circle');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM circle_data WHERE circle_id = ?').bind(id),
    env.DB.prepare('DELETE FROM docs WHERE circle_id = ?').bind(id),
    env.DB.prepare('DELETE FROM invites WHERE circle_id = ?').bind(id),
    env.DB.prepare('DELETE FROM members WHERE circle_id = ?').bind(id),
    env.DB.prepare('DELETE FROM circles WHERE id = ?').bind(id),
  ]);
  return json({ deleted: true });
}

// ---------- members ----------
async function changeMember(req, id, targetId, user, env) {
  if (await membership(env, id, user.id) !== 'owner') throw new HttpError(403, 'Only the owner can change roles');
  const { role } = await body(req);
  if (!ROLES.includes(role)) throw new HttpError(400, 'Unknown role');
  if (targetId === user.id && role !== 'owner') throw new HttpError(400, 'Make someone else owner first');
  const stmts = [env.DB.prepare('UPDATE members SET role = ? WHERE circle_id = ? AND user_id = ?').bind(role, id, targetId)];
  if (role === 'owner') stmts.push(env.DB.prepare("UPDATE members SET role = 'caregiver' WHERE circle_id = ? AND user_id = ?").bind(id, user.id)); // one owner at a time
  await env.DB.batch(stmts);
  return json({ ok: true });
}
async function removeMember(id, targetId, user, env) {
  const role = await membership(env, id, user.id);
  if (targetId !== user.id && role !== 'owner') throw new HttpError(403, 'Only the owner can remove people');
  if (targetId === user.id && role === 'owner') throw new HttpError(400, 'Hand over ownership before leaving');
  await env.DB.prepare('DELETE FROM members WHERE circle_id = ? AND user_id = ?').bind(id, targetId).run();
  return json({ removed: true });
}

// ---------- invites ----------
async function createInvite(req, id, user, env) {
  const myRole = await membership(env, id, user.id);
  if (!CAN_INVITE.has(myRole)) throw new HttpError(403, 'You cannot invite people to this circle');
  const b = await body(req);
  if (!ROLES.includes(b.role) || b.role === 'owner') throw new HttpError(400, 'Invite as caregiver, aide, viewer or recipient');
  const days = Math.min(Math.max(Number(b.ttlDays) || 7, 1), 30);
  const inviteId = randomId(12), t = now();
  await env.DB.prepare('INSERT INTO invites (id, circle_id, role, wrapped_key, wrap_iv, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(inviteId, id, b.role, str(b.wrappedKey, 200, 'wrappedKey'), str(b.wrapIv, 64, 'wrapIv'), user.id, t, t + days * 86400).run();
  return json({ id: inviteId, expiresAt: t + days * 86400 }, 201);
}
async function acceptInvite(req, inviteId, user, env) {
  const { displayName } = await body(req);
  await requireConsent(env, user);
  const inv = await env.DB.prepare('SELECT * FROM invites WHERE id = ?').bind(inviteId).first();
  if (!inv || inv.expires_at < now()) throw new HttpError(404, 'This invite has expired. Ask for a new one.');
  if (inv.used_by && inv.used_by !== user.id) throw new HttpError(410, 'This invite was already used. Ask for a new one.');
  const name = (typeof displayName === 'string' && displayName.trim()) || user.display_name || 'Helper';
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO members (circle_id, user_id, role, display_name, joined_at) VALUES (?, ?, ?, ?, ?)').bind(inv.circle_id, user.id, inv.role, name.slice(0, 80), now()),
    env.DB.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?').bind(user.id, now(), inviteId),
  ]);
  const role = await membership(env, inv.circle_id, user.id);
  return json({ circleId: inv.circle_id, role, wrappedKey: inv.wrapped_key, wrapIv: inv.wrap_iv });
}
async function listInvites(id, user, env) {
  if (!CAN_INVITE.has(await membership(env, id, user.id))) throw new HttpError(403, 'Not allowed');
  const { results } = await env.DB.prepare('SELECT id, role, created_at AS createdAt, expires_at AS expiresAt, used_at AS usedAt FROM invites WHERE circle_id = ? ORDER BY created_at DESC LIMIT 50').bind(id).all();
  return json({ invites: results });
}
async function revokeInvite(id, inviteId, user, env) {
  if (!CAN_INVITE.has(await membership(env, id, user.id))) throw new HttpError(403, 'Not allowed');
  await env.DB.prepare('DELETE FROM invites WHERE id = ? AND circle_id = ?').bind(inviteId, id).run();
  return json({ revoked: true });
}

// ---------- router ----------
async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, '').split('/').slice(2); // after /api
  const m = req.method;
  const at = (...parts) => parts.length === p.length && parts.every((x, i) => x === '*' || x === p[i]);

  if (m === 'GET' && at('health')) return json({ ok: true, app: env.APP_NAME });
  if (m === 'GET' && at('config')) return json({
    appName: env.APP_NAME,
    googleClientId: list(env.GOOGLE_CLIENT_IDS)[0] || null,
    appleClientId: list(env.APPLE_CLIENT_IDS)[0] || null,
    devLogin: env.ALLOW_DEV_LOGIN === 'true',
    emailLogin: emailReady(env),
  });
  if (m === 'POST' && at('auth', 'google')) return signInGoogle(req, env);
  if (m === 'POST' && at('auth', 'apple')) return signInApple(req, env);
  if (m === 'POST' && at('auth', 'email', 'start')) return emailStart(req, env);
  if (m === 'POST' && at('auth', 'email', 'verify')) return emailVerify(req, env);
  if (m === 'POST' && at('auth', 'dev')) return signInDev(req, env);
  if (m === 'POST' && at('auth', 'signout')) return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0` });

  const user = await currentUser(req, env);
  if (m !== 'GET' && m !== 'DELETE' && !(req.headers.get('content-type') || '').includes('application/json')) throw new HttpError(415, 'Send JSON');

  if (at('me')) return m === 'GET' ? getMe(user, env) : m === 'PATCH' ? patchMe(req, user, env) : m === 'DELETE' ? deleteMe(user, env) : null;
  if (m === 'POST' && at('circles')) return createCircle(req, user, env);
  if (m === 'POST' && at('invites', '*', 'accept')) return acceptInvite(req, p[1], user, env);
  if (p[0] === 'circles' && p[1]) {
    const id = p[1];
    if (at('circles', '*')) return m === 'GET' ? getCircle(id, user, env, url) : m === 'DELETE' ? deleteCircle(id, user, env) : null;
    if (m === 'PUT' && at('circles', '*', 'data')) return saveCircle(req, id, user, env);
    if (at('circles', '*', 'docs', '*')) { const d = docId(p[3]); return m === 'PUT' ? putDoc(req, id, d, user, env) : m === 'GET' ? getDoc(id, d, user, env) : m === 'DELETE' ? delDoc(id, d, user, env) : null; }
    if (at('circles', '*', 'members', '*')) return m === 'PATCH' ? changeMember(req, id, p[3], user, env) : m === 'DELETE' ? removeMember(id, p[3], user, env) : null;
    if (at('circles', '*', 'invites')) return m === 'POST' ? createInvite(req, id, user, env) : m === 'GET' ? listInvites(id, user, env) : null;
    if (m === 'DELETE' && at('circles', '*', 'invites', '*')) return revokeInvite(id, p[3], user, env);
  }
  return null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // The front door: visitors see the home page, signed-in people go straight to the app.
    if (url.pathname === '/' && !(req.headers.get('cookie') || '').includes(COOKIE + '='))
      return env.ASSETS.fetch(new Request(new URL('/home', url), req));
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      await ensureReady(env);
      return (await route(req, env)) || json({ error: 'Not found' }, 404);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong' }, 500);
    }
  },
};
