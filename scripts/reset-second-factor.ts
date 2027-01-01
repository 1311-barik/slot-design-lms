// Сброс второго фактора администратора, потерявшего все устройства. Сначала убедиться другим каналом, что просит он сам.
// Запуск (секреты — из файла вне workspace):
//   node --env-file=/secure/admin.env --import tsx scripts/reset-second-factor.ts --project-ref REF --email admin@example.org
import { sql } from '../src/lib/db';
import { removeSecondFactors } from '../src/lib/supabase-admin';
import { deploymentEnvironment, projectArgument } from './deployment-env';

deploymentEnvironment(process.env, 'admin', projectArgument());
const index = process.argv.indexOf('--email');
const email = (index >= 0 ? process.argv[index + 1] || '' : '').trim().toLowerCase();
try {
  const [admin] = await sql`select id from lms.profiles where email=${email} and role='admin'`;
  if (!admin) throw new Error('No administrator with this --email.');
  const removed = await removeSecondFactors(admin.id);
  console.log(`Removed devices: ${removed}. Ask the administrator to sign in and connect a new device now.`);
} finally { await sql.end(); }
