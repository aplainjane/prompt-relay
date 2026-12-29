// Copies browser libraries from node_modules into public/vendor/.
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
mkdirSync('public/vendor', { recursive: true });
copyFileSync('node_modules/tweetnacl/nacl-fast.min.js', 'public/vendor/nacl.min.js');
copyFileSync('node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', 'public/vendor/markdown-it.min.js');
copyFileSync('node_modules/lucide/dist/umd/lucide.min.js', 'public/vendor/lucide.min.js');
