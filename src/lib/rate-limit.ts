import { createHash } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { sql } from './db';
import { AppError } from './contract';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// Считает попытку в окне 15 минут; true — попытка укладывается в лимит.
export async function withinLimit(key: string, limit: number): Promise<boolean> {
  const [row] = await sql`insert into lms.rate_limits(key) values(${hash(key)}) on conflict(key) do update set hits=case when lms.rate_limits.window_at<now()-interval '15 minutes' then 1 else lms.rate_limits.hits+1 end,window_at=case when lms.rate_limits.window_at<now()-interval '15 minutes' then now() else lms.rate_limits.window_at end returning hits`;
  return row.hits <= limit;
}
export async function rateLimit(key: string, limit: number) {
  if (!await withinLimit(key, limit)) throw new AppError('rate_limit', 'Too many attempts. Try again in 15 minutes.', 429);
}

// Сеть клиента для лимитов. X-Real-IP ставит nginx. У IPv6 один клиент обычно владеет целой /64,
// поэтому отдельный адрес внутри неё не даёт новых попыток.
export function clientNetwork(address: string | null): string {
  const ip = (address || '').trim().toLowerCase();
  const mapped = ip.replace(/^::ffff:/, '');
  if (isIPv4(mapped)) return mapped;
  if (!isIPv6(ip)) return 'local';
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
