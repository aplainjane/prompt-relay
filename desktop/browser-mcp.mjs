// stdio MCP entry for local clients. All work happens in the running bridge.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { connectionFile } from './browser-tools.mjs';

let target;
try { target = JSON.parse(readFileSync(process.argv[2] || connectionFile(),'utf8')); }
catch {
  console.error('Prompt Relay is not running.');
  process.exit(1);
}
const socket = connect(target.path,()=>{
  socket.write(target.token + '\n');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on('error',()=>{
  console.error('Prompt Relay is not running.');
  process.exit(1);
});
socket.on('close',()=>process.exit(0));
