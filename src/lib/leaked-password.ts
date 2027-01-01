import { createHash } from 'node:crypto';

// Have I Been Pwned, Pwned Passwords: наружу уходят только первые 5 символов SHA-1 из 40.
// Сам пароль, полный хеш и данные пользователя сервис не получает. Ключ API не нужен.
export async function isLeakedPassword(password: string): Promise<boolean> {
  const digest = createHash('sha1').update(password).digest('hex').toUpperCase();
  const suffix = digest.slice(5);
  try {
    const response = await fetch(`https://api.pwnedpasswords.com/range/${digest.slice(0, 5)}`, {
      headers: { 'Add-Padding': 'true' }, redirect: 'error', signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // Add-Padding добавляет ложные строки со счётчиком 0: это не утечка.
    return (await response.text()).split('\n').some(line => {
      const [candidate, count] = line.trim().split(':');
      return candidate === suffix && Number(count) > 0;
    });
  } catch (error) {
    // Недоступность внешнего сервиса не должна мешать участнику создать пароль.
    console.error('leaked password check skipped', error instanceof Error ? error.name : 'unknown');
    return false;
  }
}
