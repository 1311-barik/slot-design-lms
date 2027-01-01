import { sql } from './db';
import { AppError } from './contract';
import { config } from './config';
import { identity, secondFactorNeeded, sessionClient, type Identity } from './auth';
import { rateLimit } from './rate-limit';

// Второй фактор администратора: TOTP в Supabase Auth. Секрет устройства хранит только Supabase.
const deviceNames = ['Main device', 'Spare device'];
const unavailable = () => new AppError('mfa_unavailable', 'Two-step sign-in is temporarily unavailable. Try again shortly.', 503);
type AuthFailure = { code?: string; status?: number };
function failure(error: AuthFailure) {
  if (error.status === 429) return new AppError('rate_limit', 'Too many attempts. Wait a minute and try again.', 429);
  if (error.code === 'insufficient_aal') return secondFactorNeeded();
  if (error.code === 'mfa_verification_failed') return new AppError('mfa_wrong_code', 'This code is not correct or has expired. Enter the current code from your app.', 422, ['code']);
  return unavailable();
}

async function administrator(): Promise<Identity> {
  if (config().mode !== 'supabase') throw new AppError('mfa_unavailable', 'Two-step sign-in is not available in the local build.', 404);
  const person = await identity();
  const [admin] = await sql`select id from lms.profiles where id=${person.id} and role='admin' and activated_at is not null and revoked_at is null and access_ends_at>now()`;
  if (!admin) throw new AppError('forbidden', 'Two-step sign-in is available to administrators.', 403);
  return person;
}

export async function secondFactorStatus() {
  if (config().mode !== 'supabase') return { available: false, required: false, verified: false, devices: [] };
  const person = await administrator();
  return { available: true, required: config().adminMfa, verified: person.strong, devices: person.devices };
}

export async function startDevice() {
  const person = await administrator();
  // Добавить устройство к защищённому аккаунту можно только после кода с уже подключённого.
  if (person.devices.length && !person.strong) throw secondFactorNeeded();
  const name = deviceNames.find(n => !person.devices.some(d => d.name === n));
  if (!name || person.devices.length >= deviceNames.length) throw new AppError('mfa_device_limit', 'Two devices are already connected. Remove one first.', 409);
  await rateLimit(`mfa-start:${person.id}`, 20);
  const { mfa } = (await sessionClient()).auth;
  // Брошенная настройка не должна занимать имя и место.
  for (const id of person.unfinished) {
    const { error } = await mfa.unenroll({ factorId: id });
    if (error && error.code !== 'mfa_factor_not_found') throw failure(error);
  }
  const { data, error } = await mfa.enroll({ factorType: 'totp', friendlyName: name, issuer: 'Slot Design LMS' });
  if (error) throw failure(error);
  // В готовом data URL символ # из SVG обрывает адрес, поэтому кодируем его сами.
  const svg = data.totp.qr_code.replace(/^data:image\/svg\+xml;utf-8,/, '');
  return { deviceId: data.id, qr: `data:image/svg+xml,${encodeURIComponent(svg)}`, secret: data.totp.secret };
}

// deviceId передаётся при подключении нового устройства; при входе подходит код с любого подключённого.
export async function confirmCode(code: string, network: string, deviceId?: string) {
  const person = await administrator();
  if (deviceId && !person.unfinished.includes(deviceId)) throw new AppError('mfa_setup_expired', 'This setup has expired. Start again.', 409);
  if (deviceId && person.devices.length && !person.strong) throw secondFactorNeeded();
  if (!deviceId && !person.devices.length) throw new AppError('mfa_setup_required', 'Set up two-step sign-in to continue.', 403);
  await rateLimit(`mfa:${person.id}:${network}`, 10);
  await rateLimit(`mfa-all:${person.id}`, 30);
  const { mfa } = (await sessionClient()).auth;
  let last: AuthFailure = {};
  for (const factorId of deviceId ? [deviceId] : person.devices.map(d => d.id)) {
    const { error } = await mfa.challengeAndVerify({ factorId, code });
    if (!error) return { ok: true };
    last = error;
    if (error.code !== 'mfa_verification_failed') break;
  }
  throw failure(last);
}

export async function removeDevice(deviceId: string) {
  const person = await administrator();
  if (!person.strong) throw secondFactorNeeded();
  if (!person.devices.some(d => d.id === deviceId)) throw new AppError('not_found', 'This device is no longer connected.', 404);
  if (config().adminMfa && person.devices.length === 1) throw new AppError('mfa_last_device', 'Connect another device before removing this one.', 409);
  const { error } = await (await sessionClient()).auth.mfa.unenroll({ factorId: deviceId });
  if (error) throw failure(error);
  return { ok: true };
}
