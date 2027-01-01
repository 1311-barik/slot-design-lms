import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sql } from '../src/lib/db';
import { passwordLogin, requestLink, setPassword } from '../src/lib/auth';
import { isLeakedPassword } from '../src/lib/leaked-password';
import { clientNetwork } from '../src/lib/rate-limit';

const email = 'alex@example.test';
const user = '10000000-0000-4000-8000-000000000001';
const realFetch = globalThis.fetch;
after(() => sql.end());
beforeEach(async () => { await sql`delete from lms.rate_limits`; });

const attempt = (network: string, address = email) => passwordLogin(address, 'not the password', network).then(() => 'ok', (e: any) => e.code);

async function inSupabaseMode(run: () => Promise<void>) {
  const values = { LMS_MODE: 'supabase', SUPABASE_URL: 'https://synthetic.invalid', SUPABASE_ANON_KEY: 'synthetic' };
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { await run(); } finally {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
async function withFetch(stub: typeof fetch, run: () => Promise<void>) {
  globalThis.fetch = stub;
  try { await run(); } finally { globalThis.fetch = realFetch; }
}
const sha1 = (password: string) => createHash('sha1').update(password).digest('hex').toUpperCase();

test('wrong passwords from one network do not lock the account owner out', async () => {
  for (let i = 0; i < 10; i++) assert.equal(await attempt('203.0.113.1'), 'wrong_password');
  assert.equal(await attempt('203.0.113.1'), 'rate_limit');
  assert.equal(await attempt('203.0.113.1', email.toUpperCase()), 'rate_limit', 'letter case gives no extra attempts');
  assert.equal(await attempt('198.51.100.7'), 'wrong_password', 'another network is still served');
});

test('guessing from many networks is capped per account', async () => {
  for (let n = 0; n < 10; n++) for (let i = 0; i < 12; i++) await attempt(`203.0.113.${n}`);
  assert.equal(await attempt('198.51.100.7'), 'rate_limit');
  assert.equal(await attempt('198.51.100.7', 'sam@example.test'), 'wrong_password', 'other accounts are unaffected');
});

test('link requests cannot flood a mailbox or block the owner', async () => {
  await inSupabaseMode(async () => {
    const queued = async () => (await sql`select count(*)::int as n from lms.notifications where kind='auth.link_requested' and recipient_id=${user}`)[0].n;
    const start = await queued();
    for (let i = 0; i < 6; i++) await requestLink(email, '203.0.113.1');
    await assert.rejects(requestLink(email, '203.0.113.1'), (e: any) => e.code === 'rate_limit');
    assert.equal(await queued() - start, 3);
    const owner = await requestLink(email, '198.51.100.7');
    assert.deepEqual(owner, await requestLink('nobody@example.test', '198.51.100.7'), 'the answer does not reveal the cap or the account');
    assert.equal(await queued() - start, 3);
  });
  await sql`delete from lms.notifications where kind='auth.link_requested' and recipient_id=${user}`;
});

test('a breached password is rejected before anything is saved', async () => {
  const password = 'synthetic breached phrase'; const digest = sha1(password);
  const [before] = await sql`select password_set_at from lms.profiles where id=${user}`;
  await inSupabaseMode(() => withFetch(async () => new Response(`${digest.slice(5)}:42\r\n`), () =>
    assert.rejects(setPassword(user, password), (e: any) => e.code === 'weak_password' && e.status === 422 && /data breach/.test(e.message))));
  const [now] = await sql`select password_set_at from lms.profiles where id=${user}`;
  assert.deepEqual(now, before);
});

test('only a five-character hash prefix leaves the server', async () => {
  const password = 'synthetic private phrase'; const requests: string[] = [];
  await withFetch(async (input, init) => { requests.push(`${input} ${JSON.stringify(init?.headers)} ${init?.body ?? ''}`); return new Response('0'.repeat(35) + ':9'); },
    async () => assert.equal(await isLeakedPassword(password), false));
  assert.equal(requests.length, 1);
  assert.ok(requests[0].startsWith(`https://api.pwnedpasswords.com/range/${sha1(password).slice(0, 5)} `));
  assert.ok(!requests[0].includes(password) && !requests[0].toUpperCase().includes(sha1(password).slice(5)));
});

test('padding entries and an unavailable service do not reject a password', async () => {
  const password = 'synthetic ordinary phrase';
  await withFetch(async () => new Response(`${sha1(password).slice(5)}:0`), async () => assert.equal(await isLeakedPassword(password), false));
  await withFetch(async () => new Response('', { status: 503 }), async () => assert.equal(await isLeakedPassword(password), false));
  await withFetch(async () => { throw new TypeError('offline'); }, async () => assert.equal(await isLeakedPassword(password), false));
});

test('one IPv6 network shares a limit', () => {
  assert.equal(clientNetwork('2001:db8:1:2::1'), clientNetwork('2001:db8:1:2:ffff:1:2:3'));
  assert.notEqual(clientNetwork('2001:db8:1:2::1'), clientNetwork('2001:db8:1:3::1'));
  assert.equal(clientNetwork('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(clientNetwork('::1'), '0:0:0:0::/64');
  assert.equal(clientNetwork('::ffff:203.0.113.1'), '203.0.113.1');
  assert.equal(clientNetwork('203.0.113.1'), '203.0.113.1');
  for (const value of [null, '', 'not-an-ip']) assert.equal(clientNetwork(value), 'local');
});
