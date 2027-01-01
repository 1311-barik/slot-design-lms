import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { sql, type Tx } from './db';
import { AppError } from './contract';
import { config } from './config';
import { earlyCommencement } from './early-commencement';
import { createAccessLink, withAccessLink } from './access-links';
import { serviceClient } from './supabase-admin';
import { rateLimit, withinLimit } from './rate-limit';
import { isLeakedPassword } from './leaked-password';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const cookieName = 'lms_session';
async function supabase() {
  config();
  const jar = await cookies();
  return createServerClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
    cookies: { getAll: () => jar.getAll(), setAll: values => values.forEach(({ name, value, options }) => jar.set(name, value, { ...options, httpOnly: true, sameSite: 'lax', secure: new URL(config().origin).protocol === 'https:' })) },
  });
}
// Первый вход фиксируется один раз; событие для письма администраторам — в той же операции.
async function activate(db: typeof sql | Tx, id: string) {
  await db`with first as (update lms.profiles set activated_at=now() where id=${id} and activated_at is null and revoked_at is null and access_ends_at>now() returning id)
    insert into lms.outbox(kind,aggregate_id) select 'participant.activated', id from first on conflict do nothing`;
}
export { supabase as sessionClient };
export async function requestLink(email: string, network = 'local') {
  const cfg = config();
  email = email.toLowerCase();
  await rateLimit(`email:${email}:${network}`, 6);
  const [profile] = await sql`select id,role,revoked_at,access_ends_at from lms.profiles where email=${email}`;
  const generic = { message: 'If you have course access, a personal sign-in link is on its way. Keep it private.' };
  if (!profile || profile.revoked_at || new Date(profile.access_ends_at) <= new Date()) return generic;
  if (cfg.mode === 'local') {
    if (!email.endsWith('@example.test')) return generic;
    if (profile.role==='participant') return { ...generic, localLink: await createAccessLink(email), localEmail: email };
    const token=randomBytes(32).toString('hex');
    await sql`insert into lms.dev_tokens(hash,profile_id,expires_at) values(${hash(token)},${profile.id},now()+interval '15 minutes')`;
    return { ...generic, localLink: `${cfg.origin}/#token=${token}`, localEmail: email };
  }
  // Общий предел писем на адрес: чужие запросы не засыпают ящик. Ответ прежний — недавние письма уже отправлены,
  // и отказ 429 здесь позволил бы постороннему лишить человека запасного входа.
  if (!await withinLimit(`email-sent:${email}`, 3)) return generic;
  // Повторный вход и восстановление идут через тот же корпоративный SMTP, что и первое приглашение.
  // Ссылка создаётся перед отправкой; открытый секрет не хранится в очереди и не раскрывается через API.
  const lifetime=profile.role==='participant' ? 'This link has no time limit while your course access is active and can be used again.' : 'This team sign-in link works once and expires soon.';
  await sql`insert into lms.notifications(dedupe_key,kind,recipient_id,subject,body,link_path)
    values(${`auth.link:${randomUUID()}`},'auth.link_requested',${profile.id},'Your Slot Design sign-in link',${`Hi,\n\nOpen your personal sign-in link:\n{{SIGN_IN_LINK}}\n\nChoose “Continue to course”. ${lifetime} Keep it private and do not forward it. If you did not ask for it, you can ignore this email.`},'/')`;
  return generic;
}
// Постоянная ссылка проверяется в LMS. Короткий Supabase OTP создаётся и обменивается только здесь,
// непосредственно при нажатии Continue; в письмо и браузер он не передаётся.
export async function exchangeAccessLink(token: string) {
  const local = config().mode === 'local';
  const session = local ? randomBytes(32).toString('hex') : '';
  await withAccessLink(token, async (tx, person) => {
    if (local) {
      await tx`insert into lms.dev_sessions values(${hash(session)},${person.id},now()+interval '8 hours')`;
    } else {
      const generated = await serviceClient().auth.admin.generateLink({ type: 'magiclink', email: person.email });
      const fresh = generated.data?.properties?.hashed_token;
      if (generated.error || !fresh) throw new AppError('sign_in_unavailable', 'Sign-in is temporarily unavailable. Try the same link again.', 503);
      const verified = await (await supabase()).auth.verifyOtp({ token_hash: fresh, type: 'email' });
      if (verified.error || verified.data.user?.id !== person.id) throw new AppError('sign_in_unavailable', 'Sign-in is temporarily unavailable. Try the same link again.', 503);
    }
    await activate(tx, person.id);
  });
  if (local) (await cookies()).set(cookieName, session, { httpOnly: true, sameSite: 'lax', secure: false, path: '/', maxAge: 8 * 3600 });
}
export async function exchange(token: string | null, code: string | null = null, flowId?: string) {
  const invalid = () => new AppError('invalid_link', 'This sign-in link is invalid or expired. Request a new link.', 401);
  const cfg = config();
  // Стандартное письмо Supabase возвращает PKCE-код; работает в том же браузере, где запрошен вход.
  if (code !== null) {
    if (cfg.mode !== 'supabase' || !/^[a-zA-Z0-9-]{16,512}$/.test(code)) throw invalid();
    const verifier = (await cookies()).getAll().some(c => c.name.endsWith('-auth-token-code-verifier'));
    const { data, error } = await (await supabase()).auth.exchangeCodeForSession(code, flowId ? { flowId } : undefined);
    // Только код ошибки и наличие cookie, без значений: нужно для разбора неудачных входов.
    if (error || !data.user) console.error('sign-in code exchange failed', JSON.stringify({ name: error?.name, code: error?.code, status: error?.status, message: error?.message, verifierCookie: verifier }));
    if (error || !data.user) throw new AppError('invalid_link', 'This sign-in link is invalid, expired or was opened in another browser. Request a new link here.', 401);
    await activate(sql, data.user.id);
    return;
  }
  if (!token || !/^[a-zA-Z0-9_-]{32,512}$/.test(token)) throw invalid();
  if (cfg.mode === 'local') {
    const session = randomBytes(32).toString('hex');
    await sql.begin(async tx => {
      const [link] = await tx`select * from lms.dev_tokens where hash=${hash(token)} and used_at is null and expires_at>now() for update`;
      if (!link) throw new AppError('invalid_link', 'This sign-in link is invalid or expired. Request a new link.', 401);
      await tx`select pg_advisory_xact_lock(hashtextextended(${link.profile_id},0))`;
      const [profile] = await tx`select * from lms.profiles where id=${link.profile_id} and revoked_at is null and access_ends_at>now()`;
      if (!profile) throw new AppError('access_expired', 'Course access is not active. Contact the administrator.', 403);
      await tx`update lms.dev_tokens set used_at=now() where hash=${hash(token)}`;
      await activate(tx, profile.id);
      await tx`insert into lms.dev_sessions values(${hash(session)},${profile.id},now()+interval '8 hours')`;
    });
    (await cookies()).set(cookieName, session, { httpOnly: true, sameSite: 'lax', secure: false, path: '/', maxAge: 8 * 3600 });
  } else {
    const client = await supabase();
    const { data, error } = await client.auth.verifyOtp({ token_hash: token, type: 'email' });
    if (error || !data.user) throw new AppError('invalid_link', 'This sign-in link is invalid or expired. Request a new link.', 401);
    await activate(sql, data.user.id);
  }
}
// Пароль: 8–72 символа (72 — предел bcrypt в Supabase Auth), не из одних пробелов.
export function checkPassword(password: string) {
  if ([...password].length < 8) throw new AppError('weak_password', 'Use at least 8 characters.', 422, ['password']);
  if (Buffer.byteLength(password) > 72) throw new AppError('weak_password', 'Use at most 72 characters.', 422, ['password']);
  if (!password.trim()) throw new AppError('weak_password', 'The password cannot be only spaces.', 422, ['password']);
}
async function startLocalSession(profileId: string) {
  const session = randomBytes(32).toString('hex');
  await sql`insert into lms.dev_sessions values(${hash(session)},${profileId},now()+interval '8 hours')`;
  (await cookies()).set(cookieName, session, { httpOnly: true, sameSite: 'lax', secure: false, path: '/', maxAge: 8 * 3600 });
}
function checkConsentVersion(version: string) {
  if (version !== earlyCommencement.version) throw new AppError('consent_version', 'The consent text has changed. Reload this page and review it again.', 409, ['earlyCommencementConsent']);
}
async function recordConsent(tx: Tx, profile: { id: string; name: string; email: string }, source: 'lms_registration' | 'lms_account') {
  await tx`set local role lms_runtime`;
  await tx`select set_config('app.actor',${profile.id},true)`;
  const [record] = await tx`insert into lms.early_commencement_consents(owner_id,participant_name,participant_email,course_key,course_title,consent_version,consent_text,source,terms_url,terms_sha256,terms_effective_date)
    values(${profile.id},${profile.name},${profile.email},${earlyCommencement.courseKey},${earlyCommencement.courseTitle},${earlyCommencement.version},${earlyCommencement.text},${source},${earlyCommencement.termsUrl},${earlyCommencement.termsSha256},${earlyCommencement.termsEffectiveDate})
    on conflict(owner_id,course_key) do nothing returning id`;
  // Снимок и отбивка фиксируются вместе, повтор не создаёт второе письмо.
  if (record) await tx`insert into lms.outbox(kind,aggregate_id) values('consent.early_commencement',${record.id})`;
}
// Согласие после регистрации: без смены пароля и без изменения исходной даты регистрации.
export async function acceptEarlyCommencement(user: string, version: string) {
  checkConsentVersion(version);
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${user},0))`;
    const [profile] = await tx`select id,name,email,role,password_set_at from lms.profiles where id=${user} and activated_at is not null and revoked_at is null and access_ends_at>now() for update`;
    if (!profile) throw new AppError('access_expired', 'Course access is not active. Contact the administrator.', 403);
    if (profile.role !== 'participant') throw new AppError('forbidden', 'This consent is available to course participants.', 403);
    await recordConsent(tx, { id: profile.id, name: profile.name, email: profile.email }, profile.password_set_at ? 'lms_account' : 'lms_registration');
  });
}
// Создать или сменить пароль может только вошедший пользователь; ссылка на почту остаётся запасным входом.
export async function setPassword(user: string, password: string, consent?: { version: string }) {
  checkPassword(password);
  if (consent) checkConsentVersion(consent.version);
  // До транзакции: внешний запрос не должен удерживать блокировку профиля.
  if (config().mode === 'supabase' && await isLeakedPassword(password)) throw new AppError('weak_password', 'This password has appeared in a known data breach. Choose a different one.', 422, ['password']);
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${user},0))`;
    const [profile] = await tx`select * from lms.profiles where id=${user} and activated_at is not null and revoked_at is null and access_ends_at>now() for update`;
    if (!profile) throw new AppError('access_expired', 'Course access is not active. Contact the administrator.', 403);
    const [existing] = consent ? await tx`select id from lms.early_commencement_consents where owner_id=${user} and course_key=${earlyCommencement.courseKey}` : [];
    if (consent && (profile.role !== 'participant' || (profile.password_set_at && !existing))) throw new AppError('consent_registration_only', 'This consent can only be recorded during participant registration.', 409);
    if (config().mode === 'local') {
      const salt = randomBytes(16); const derived = await derive(password, salt, 32);
      await tx`insert into lms.dev_passwords(profile_id,hash) values(${user},${`${salt.toString('hex')}:${derived.toString('hex')}`}) on conflict(profile_id) do update set hash=excluded.hash,updated_at=now()`;
    } else {
      const { error } = await (await supabase()).auth.updateUser({ password });
      // Auth и PostgreSQL — разные сервисы: после сбоя записи допускаем повтор первого сохранения того же пароля.
      if (error && !(error.code === 'same_password' && (!profile.password_set_at || (consent && existing)))) throw error.code === 'weak_password' ? new AppError('weak_password', 'Choose a stronger password.', 422, ['password'])
        : error.code === 'same_password' ? new AppError('same_password', 'Choose a password different from the current one.', 422, ['password'])
        // Supabase требует второй фактор для смены пароля, если устройство уже подключено.
        : error.code === 'insufficient_aal' ? secondFactorNeeded()
        : new AppError('password_unavailable', 'The password could not be saved. Sign in again and retry.', 503);
    }
    // Первое создание пароля — событие для администраторов; смена пароля писем не создаёт.
    await tx`with first as (select id from lms.profiles where id=${user} and password_set_at is null and role='participant')
      insert into lms.outbox(kind,aggregate_id) select 'participant.password', id from first on conflict do nothing`;
    await tx`update lms.profiles set password_set_at=coalesce(password_set_at,clock_timestamp()) where id=${user}`;
    if (consent && !existing) await recordConsent(tx, { id: user, name: profile.name, email: profile.email }, 'lms_registration');
  });
}
// Ответ один для неизвестного адреса и неверного пароля: не раскрываем, есть ли аккаунт.
export async function passwordLogin(email: string, password: string, network = 'local') {
  email = email.trim().toLowerCase();
  // Основной лимит — на пару «адрес + сеть»: чужие попытки не блокируют владельца аккаунта.
  // Общий предел сдерживает подбор с многих сетей; одна сеть добавляет в него не больше 10 попыток.
  await rateLimit(`password:${email}:${network}`, 10);
  await rateLimit(`password-all:${email}`, 100);
  const wrong = () => new AppError('wrong_password', 'Email or password is incorrect.', 401);
  const [profile] = await sql`select * from lms.profiles where email=${email}`;
  if (config().mode === 'local') {
    const [stored] = profile ? await sql`select hash from lms.dev_passwords where profile_id=${profile.id}` : [];
    const [salt, expected] = String(stored?.hash || ':').split(':');
    const derived = await derive(password, Buffer.from(salt || '00', 'hex'), 32);
    if (!stored || !timingSafeEqual(derived, Buffer.from(expected, 'hex'))) throw wrong();
  } else {
    const { data, error } = await (await supabase()).auth.signInWithPassword({ email, password });
    if (error || !data.user) throw wrong();
  }
  if (!profile || profile.revoked_at || new Date(profile.access_ends_at) <= new Date()) {
    if (config().mode !== 'local') await (await supabase()).auth.signOut();
    throw profile ? new AppError('access_expired', 'Course access is not active. Contact the administrator.', 403) : wrong();
  }
  await activate(sql, profile.id);
  if (config().mode === 'local') await startLocalSession(profile.id);
}
export type Identity = { id: string; strong: boolean; devices: { id: string; name: string; addedAt: string }[]; unfinished: string[] };
const signedOut = () => new AppError('unauthenticated', 'Your session ended. Sign in again to continue.', 401);
export const secondFactorNeeded = () => new AppError('mfa_required', 'Enter the code from your authenticator app to continue.', 403);

// Только личность и уровень сессии. Для доступа к данным использовать actor(): он проверяет второй фактор.
export async function identity(): Promise<Identity> {
  if (config().mode === 'local') {
    const session = (await cookies()).get(cookieName)?.value;
    const [row] = session ? await sql`select profile_id from lms.dev_sessions where hash=${hash(session)} and expires_at>now()` : [];
    if (!row) throw signedOut();
    return { id: row.profile_id, strong: false, devices: [], unfinished: [] };
  }
  const client = await supabase();
  const token = (await client.auth.getSession()).data.session?.access_token;
  if (!token) throw signedOut();
  // Supabase проверяет именно этот токен; только после этого можно верить его полю aal.
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw signedOut();
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { aal?: string };
  const factors = (data.user.factors || []).filter(f => f.factor_type === 'totp');
  return {
    id: data.user.id, strong: claims.aal === 'aal2',
    devices: factors.filter(f => f.status === 'verified').map(f => ({ id: f.id, name: f.friendly_name || 'Authenticator', addedAt: f.created_at })),
    unfinished: factors.filter(f => f.status !== 'verified').map(f => f.id),
  };
}
// Единая точка входа защищённых запросов: новый адрес API получает проверку второго фактора автоматически.
export async function actor() {
  const person = await identity();
  if (config().adminMfa && !person.strong) {
    const [profile] = await sql`select role from lms.profiles where id=${person.id}`;
    if (profile?.role === 'admin') throw person.devices.length ? secondFactorNeeded() : new AppError('mfa_setup_required', 'Set up two-step sign-in to continue.', 403);
  }
  return person.id;
}
export async function logout() {
  if (config().mode === 'local') {
    const jar = await cookies();
    const session = jar.get(cookieName)?.value;
    if (session) await sql`delete from lms.dev_sessions where hash=${hash(session)}`;
    jar.delete(cookieName);
  } else { await (await supabase()).auth.signOut(); }
}
