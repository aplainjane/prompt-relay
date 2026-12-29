import {connect} from 'node:net';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

process.chdir(fileURLToPath(new URL('../',import.meta.url)));
execFileSync('/usr/bin/systemctl',['--user','start','prompt-relay.service'],{timeout:15000});
const pipe=connect('private/bridge.sock');
pipe.on('error',()=>process.exit(1));
pipe.on('close',()=>process.exit(0));
process.stdout.on('error',()=>process.exit(1));
process.stdin.on('end',()=>pipe.destroy());
pipe.on('connect',()=>{
  process.stdin.pipe(pipe);
  pipe.pipe(process.stdout);
});
