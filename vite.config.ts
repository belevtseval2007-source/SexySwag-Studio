import { defineConfig } from 'vite';
import fs from 'node:fs';

// В Windows путь может прийти в коротком 8.3-виде (C:\Users\AACE~1\...), тогда Rollup не может
// посчитать относительный путь до index.html и падает. Нормализуем корень через realpath.
const projectRoot = fs.realpathSync(process.cwd());

// base: './' нужен, чтобы собранный билд работал из файловой системы (file://) внутри Electron.
export default defineConfig({
  base: './',
  root: projectRoot,
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome126',
  },
});
