// Генерує пароль для сторінки статистики, записує його в admin-password.txt (не в git)
// і передає в секрет ADMIN_TOKEN воркера напряму через stdin (без BOM від PowerShell).
// Запуск з кореня репозиторію: node scripts/set-admin-password.mjs
import { randomInt } from 'node:crypto';
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // без схожих символів (l/1, o/0)
const group = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
const password = [group(), group(), group(), group()].join('-');

execSync('npx wrangler secret put ADMIN_TOKEN', { cwd: new URL('../worker/', import.meta.url), input: password, stdio: ['pipe', 'inherit', 'inherit'], shell: true });
writeFileSync(new URL('../admin-password.txt', import.meta.url), `Пароль до сторінки статистики «Є світло?»:\n${password}\n\nСторінка: https://asdevius-ai.github.io/ye-svitlo/admin.html\n`);
console.log('Пароль збережено в admin-password.txt');
