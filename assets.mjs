import { copyFileSync } from 'node:fs';

copyFileSync('node_modules/tweetnacl/nacl-fast.min.js', 'public/nacl.min.js');
copyFileSync('node_modules/lucide/dist/umd/lucide.min.js', 'public/lucide.min.js');
