// Имитация Supabase Auth для локальных проверок второго фактора: только loopback и синтетические аккаунты.
// Правила уровня сессии (aal) повторяют Supabase; коды считаются по RFC 6238.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function totp(secret: string, at = Date.now()) {
  const bits = [...secret].map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) || []).map(b => parseInt(b, 2)));
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest(); const offset = mac[19] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
type Factor = { id: string; friendly_name: string; factor_type: 'totp'; status: 'verified' | 'unverified'; created_at: string; updated_at: string; secret: string };
type Person = { id: string; email: string; password: string; factors: Factor[] };
type Session = { id: string; user: string; aal: 'aal1' | 'aal2' };

export async function startFakeAuth(port: number, people: Omit<Person, 'factors'>[]): Promise<{ server: Server; people: Person[] }> {
  const signing = randomBytes(32); const users: Person[] = people.map(p => ({ ...p, factors: [] }));
  const sessions = new Map<string, Session>(); const refresh = new Map<string, string>(); const links = new Map<string, string>();
  const sign = (body: string) => createHmac('sha256', signing).update(body).digest('base64url');
  const shown = (p: Person) => ({ id: p.id, aud: 'authenticated', role: 'authenticated', email: p.email, app_metadata: {}, user_metadata: {}, created_at: '2026-11-01T00:00:00Z', factors: p.factors.map(({ secret: _, ...f }) => f) });
  const issue = (s: Session) => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const body = [{ alg: 'HS256', typ: 'JWT' }, { sub: s.user, session_id: s.id, aal: s.aal, exp, role: 'authenticated' }].map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
    const token = randomBytes(12).toString('hex'); refresh.set(token, s.id); sessions.set(s.id, s);
    return { access_token: `${body}.${sign(body)}`, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: token, user: shown(users.find(u => u.id === s.user)!) };
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' }); res.end(JSON.stringify(value)); };
    const fail = (status: number, code: string) => send(status, { code, message: code });
    let raw = ''; for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : {}; const url = new URL(req.url!, 'http://127.0.0.1'); const path = url.pathname.replace('/auth/v1', '');
    if (path.startsWith('/admin/')) {
      if (req.headers.authorization !== 'Bearer fake-service-key') return fail(403, 'not_admin');
      if (path === '/admin/generate_link') {
        const person = users.find(u => u.email === input.email); if (!person) return fail(404, 'user_not_found');
        const token = randomBytes(28).toString('hex'); links.set(token, person.id);
        return send(200, { ...shown(person), hashed_token: token, action_link: '', email_otp: '', redirect_to: '', verification_type: 'magiclink' });
      }
      const [, , , userId, , factorId] = path.split('/'); const person = users.find(u => u.id === userId); if (!person) return fail(404, 'user_not_found');
      if (req.method === 'GET') return send(200, shown(person).factors);
      person.factors = person.factors.filter(f => f.id !== factorId); return send(200, { id: factorId });
    }
    if (path === '/token' && url.searchParams.get('grant_type') === 'password') {
      const person = users.find(u => u.email === input.email && u.password === input.password);
      return person ? send(200, issue({ id: randomUUID(), user: person.id, aal: 'aal1' })) : fail(400, 'invalid_credentials');
    }
    if (path === '/token') { const s = sessions.get(refresh.get(input.refresh_token) || ''); return s ? send(200, issue(s)) : fail(400, 'refresh_token_not_found'); }
    if (path === '/verify') { const id = links.get(input.token_hash); links.delete(input.token_hash); return id ? send(200, issue({ id: randomUUID(), user: id, aal: 'aal1' })) : fail(403, 'otp_expired'); }
    const token = (req.headers.authorization || '').replace('Bearer ', ''); const cut = token.lastIndexOf('.');
    if (cut < 0 || sign(token.slice(0, cut)) !== token.slice(cut + 1)) return fail(403, 'bad_jwt');
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); const session = sessions.get(claims.session_id);
    if (!session) return fail(403, 'session_not_found');
    const person = users.find(u => u.id === session.user)!; const protectedAccount = person.factors.some(f => f.status === 'verified'); const strong = claims.aal === 'aal2';
    if (path === '/logout') { sessions.delete(session.id); res.writeHead(204).end(); return; }
    if (path === '/user' && req.method === 'GET') return send(200, shown(person));
    if (path === '/user') { if (protectedAccount && !strong) return fail(401, 'insufficient_aal'); person.password = input.password; return send(200, shown(person)); }
    if (path === '/factors') {
      if (protectedAccount && !strong) return fail(403, 'insufficient_aal');
      if (person.factors.some(f => f.friendly_name === input.friendly_name)) return fail(422, 'mfa_factor_name_conflict');
      const secret = [...randomBytes(32)].map(b => alphabet[b & 31]).join(''); const now = new Date().toISOString();
      const factor: Factor = { id: randomUUID(), friendly_name: input.friendly_name, factor_type: 'totp', status: 'unverified', created_at: now, updated_at: now, secret }; person.factors.push(factor);
      return send(200, { id: factor.id, type: 'totp', friendly_name: factor.friendly_name, totp: { qr_code: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><path fill="#000" d="M0 0h3v3H0zM6 0h3v3H6zM0 6h3v3H0zM4 4h1v1H4z"/></svg>', secret, uri: '' } });
    }
    const [, , factorId, action] = path.split('/'); const factor = person.factors.find(f => f.id === factorId); if (!factor) return fail(404, 'mfa_factor_not_found');
    if (req.method === 'DELETE') { if (factor.status === 'verified' && !strong) return fail(422, 'insufficient_aal'); person.factors = person.factors.filter(f => f !== factor); return send(200, { id: factorId }); }
    if (action === 'challenge') return send(200, { id: randomUUID(), type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 });
    // Как и Supabase, принимаем соседний интервал: код мог смениться в пути.
    if (![0, 30_000].some(ago => input.code === totp(factor.secret, Date.now() - ago))) return fail(422, 'mfa_verification_failed');
    factor.status = 'verified';
    // Supabase завершает остальные сессии с более низким уровнем.
    for (const s of [...sessions.values()]) if (s.user === person.id && s.id !== session.id && s.aal === 'aal1') sessions.delete(s.id);
    send(200, issue({ ...session, aal: 'aal2' }));
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  return { server, people: users };
}
