// Второй фактор администратора через HTTP в режиме supabase. Нужны npm run build и локальная тестовая база (DATABASE_URL).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { startFakeAuth, totp } from './fake-supabase-auth';
import { sql } from '../src/lib/db';
import { removeSecondFactors } from '../src/lib/supabase-admin';

if (!/@127\.0\.0\.1:\d+\/igaming_lms_test$/.test(process.env.DATABASE_URL || '')) throw new Error('Runs only against the local igaming_lms_test database.');
const id = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const password = 'synthetic staff phrase';
const { server: auth, people } = await startFakeAuth(8796, [{ id: id(1), email: 'alex@example.test', password }, { id: id(3), email: 'expert@example.test', password }, { id: id(4), email: 'admin@example.test', password }]);
const admin = people[2];
const base = { ...process.env, LMS_MODE: 'supabase', SUPABASE_URL: 'http://127.0.0.1:8796', SUPABASE_ANON_KEY: 'fake-anon-key', SUPABASE_SERVICE_ROLE_KEY: 'fake-service-key', SUPABASE_STORAGE_BUCKET: 'unused' };
Object.assign(process.env, { SUPABASE_URL: base.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: base.SUPABASE_SERVICE_ROLE_KEY });
const launch = (port: number, mfa: string) => spawn(process.execPath, ['scripts/next.mjs', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...base, APP_ORIGIN: `http://127.0.0.1:${port}`, LMS_ADMIN_MFA: mfa }, stdio: 'ignore' });
const REQUIRED = 8794, OFF = 8795, BROKEN = 8797;
const servers = [launch(REQUIRED, 'required'), launch(OFF, 'off'), launch(BROKEN, 'requird')];

type Jar = Map<string, string>;
async function call(path: string, body: unknown, jar: Jar = new Map(), port = REQUIRED, ip = '203.0.113.1') {
  const origin = `http://127.0.0.1:${port}`;
  const r = await fetch(`${origin}/api/v1/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Real-IP': ip, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const line of r.headers.getSetCookie()) { const [pair] = line.split(';'); const cut = pair.indexOf('='); const value = pair.slice(cut + 1); if (value && !/Max-Age=0/i.test(line)) jar.set(pair.slice(0, cut), value); else jar.delete(pair.slice(0, cut)); }
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function signIn(email: string, port = REQUIRED, secret = password) { const jar: Jar = new Map(); assert.equal((await call('auth/password-login', { email, password: secret }, jar, port)).status, 200); return jar; }
const refused = async (jar: Jar, code: string, path = 'workspace', body?: unknown) => { const r = await call(path, body, jar); assert.deepEqual([r.status, r.body.code], [403, code], path); };
const now = () => totp(admin.factors.find(f => f.status === 'verified')!.secret);
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

try {
  for (const port of [REQUIRED, OFF]) for (let i = 0; ; i++) { if ((await call('config', undefined, new Map(), port).catch(() => null))?.status === 200) break; if (i > 60) throw new Error('Server did not start.'); await new Promise(r => setTimeout(r, 250)); }
  await sql`delete from lms.rate_limits`;

  // Без устройства администратору закрыто всё, остальным ролям — ничего нового.
  const first = await signIn(admin.email); const stale = await signIn(admin.email);
  const everything: [string, unknown?][] = [['workspace'], ['workspace?preview=student'], ['workspace?preview=expert'], ['files/20000000-0000-4000-8000-000000000001/download'], ['files/20000000-0000-4000-8000-000000000001/play'], ['uploads', {}], ['commands', { action: 'enrollment.invite', input: { email: 'new@example.test' } }], ['auth/password', { password: 'another synthetic phrase' }]];
  for (const [path, body] of everything) await refused(first, 'mfa_setup_required', path, body);
  assert.equal((await call('workspace', undefined, await signIn('expert@example.test'))).status, 200);
  const learner = await signIn('alex@example.test');
  assert.notEqual((await call('workspace', undefined, learner)).status, 403);
  for (const path of ['auth/mfa', 'auth/mfa/start']) await refused(learner, 'forbidden', path, path.endsWith('start') ? {} : undefined);
  assert.equal((await call('auth/mfa/start', {})).status, 401);

  // Подключение: брошенная попытка не мешает, неверный код не подключает.
  assert.equal((await call('auth/mfa/start', {}, first)).status, 200);
  const setup = await call('auth/mfa/start', {}, first); assert.equal(setup.status, 200);
  assert.equal(admin.factors.length, 1); assert.ok(setup.body.qr.startsWith('data:image/svg+xml,%3Csvg')); assert.ok(!setup.body.qr.includes('#'));
  const connect = (code: string) => call('auth/mfa/verify', { code, deviceId: setup.body.deviceId }, first);
  assert.deepEqual([(await connect('12ab')).status, (await connect(wrong(totp(setup.body.secret)))).body.code], [422, 'mfa_wrong_code']);
  await refused(first, 'mfa_setup_required');
  assert.equal((await connect(totp(setup.body.secret))).status, 200);
  const open = await call('workspace', undefined, first); assert.equal(open.status, 200); assert.equal(open.body.me.role, 'admin');
  assert.equal((await call('workspace', undefined, stale)).status, 401, 'older password-only sessions end');

  // Новый вход: пароль и ссылка из письма одинаково требуют код; своё устройство злоумышленник подключить не может.
  const next = await signIn(admin.email);
  for (const [path, body] of everything) await refused(next, 'mfa_required', path, body);
  await refused(next, 'mfa_required', 'auth/mfa/start', {});
  await refused(next, 'mfa_required', 'auth/mfa/remove', { deviceId: admin.factors[0].id });
  const link = await (await fetch('http://127.0.0.1:8796/auth/v1/admin/generate_link', { method: 'POST', headers: { Authorization: 'Bearer fake-service-key' }, body: JSON.stringify({ email: admin.email }) })).json() as { hashed_token: string };
  const linked: Jar = new Map(); assert.equal((await call('auth/exchange', { token: link.hashed_token }, linked)).status, 200);
  await refused(linked, 'mfa_required');
  // Подделка уровня в cookie не проходит: подпись токена проверяет Supabase.
  const forged: Jar = new Map([...linked].map(([k, v]) => {
    const session = JSON.parse(Buffer.from(v.replace('base64-', ''), 'base64url').toString()); const parts = session.access_token.split('.');
    parts[1] = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1], 'base64url').toString()), aal: 'aal2' })).toString('base64url');
    return [k, `base64-${Buffer.from(JSON.stringify({ ...session, access_token: parts.join('.') })).toString('base64url')}`];
  }));
  assert.equal((await call('workspace', undefined, forged)).status, 401);
  assert.equal((await call('auth/mfa/verify', { code: `${now().slice(0, 3)} ${now().slice(3)}` }, next)).status, 200, 'a space in the code is accepted');
  assert.equal((await call('workspace', undefined, next)).status, 200);

  // Запасное устройство и запрет остаться без устройств.
  assert.equal((await call('auth/mfa/remove', { deviceId: admin.factors[0].id }, next)).body.code, 'mfa_last_device');
  const spare = await call('auth/mfa/start', {}, next); assert.equal(spare.status, 200);
  assert.equal((await call('auth/mfa/verify', { code: totp(spare.body.secret), deviceId: spare.body.deviceId }, next)).status, 200);
  assert.deepEqual((await call('auth/mfa', undefined, next)).body.devices.map((d: { name: string }) => d.name), ['Main device', 'Spare device']);
  assert.equal((await call('auth/mfa/start', {}, next)).body.code, 'mfa_device_limit');
  const withSpare = await signIn(admin.email);
  assert.equal((await call('auth/mfa/verify', { code: totp(spare.body.secret) }, withSpare)).status, 200);
  assert.equal((await call('auth/mfa/remove', { deviceId: admin.factors[0].id }, withSpare)).status, 200);
  assert.equal(admin.factors.length, 1);

  // Выключенная настройка снимает требование кода, но смена пароля защищённого аккаунта его просит.
  const relaxed = await signIn(admin.email, OFF);
  assert.equal((await call('workspace', undefined, relaxed, OFF)).status, 200);
  const change = await call('auth/password', { password: `unlikely synthetic phrase ${Date.now()}` }, relaxed, OFF);
  assert.deepEqual([change.status, change.body.code], [403, 'mfa_required']);
  assert.equal((await call('config', undefined, new Map(), BROKEN)).status, 503, 'a typo in the setting does not disable protection silently');

  // Подбор кода ограничен; другая сеть владельца не блокируется.
  await sql`delete from lms.rate_limits`;
  const guess = await signIn(admin.email);
  for (let i = 0; i < 10; i++) assert.equal((await call('auth/mfa/verify', { code: wrong(now()) }, guess, REQUIRED, '198.51.100.9')).body.code, 'mfa_wrong_code');
  assert.equal((await call('auth/mfa/verify', { code: now() }, guess, REQUIRED, '198.51.100.9')).status, 429);
  assert.equal((await call('auth/mfa/verify', { code: now() }, guess)).status, 200);

  // Сброс после потери телефона возвращает к первой настройке.
  assert.equal(await removeSecondFactors(admin.id), 1);
  await refused(await signIn(admin.email), 'mfa_setup_required');
  console.log('Second factor HTTP passed: gate on every route, setup, password and link sign-in, forged level, spare device, off mode, code guessing and reset.');
} finally { for (const s of servers) s.kill(); auth.close(); auth.closeAllConnections(); await sql.end(); }
