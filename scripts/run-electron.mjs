// Обёртка запуска Electron.
// Нужна потому, что npm/npx (и некоторые окружения CI) выставляют ELECTRON_RUN_AS_NODE=1,
// из-за чего electron.exe ведёт себя как обычный Node и не создаёт окно. Здесь мы явно
// убираем эту переменную из окружения дочернего процесса.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

let electronBinary = '';
try {
  // Пакет electron экспортирует путь к скачанному бинарнику.
  electronBinary = require('electron');
} catch {
  console.error('Не найден пакет electron. Выполни npm install.');
  process.exit(1);
}

if (typeof electronBinary !== 'string') {
  console.error('Пакет electron не вернул путь к бинарнику.');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = [path.join(projectRoot, 'electron', 'main.cjs'), ...process.argv.slice(2)];
const child = spawn(electronBinary, args, { cwd: projectRoot, stdio: 'inherit', env });

child.on('error', (error) => {
  console.error('Не удалось запустить Electron:', error);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : (code ?? 0));
});
