import { copyFileSync } from 'node:fs';

copyFileSync('node_modules/tweetnacl/nacl-fast.min.js', 'public/nacl.min.js');
copyFileSync('node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', 'public/markdown-it.min.js');
copyFileSync('node_modules/lucide/dist/umd/lucide.min.js', 'public/lucide.min.js');
