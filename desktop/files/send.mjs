import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { hostPath, mcpReply } from '../browser/tools.mjs';
import { replyFiles } from '../clients/replies.mjs';
import { remember, sendLimit as limit } from './attachments.mjs';

export const filesServer = 'relay_files';
export const sendTool = 'mcp__' + filesServer + '__send_files';
const megabytes = limit / 1048576 + ' MB';
const tools = [{
  name:'send_files',
  description:'Show files or pictures to the user in the chat, attached to your reply. They can preview and download them on any device. ' +
    'Up to 5 files and ' + megabytes + ' in one turn. Accepts files on the workstation and files inside the virtual machine.',
  inputSchema:{type:'object',additionalProperties:false,required:['paths'],properties:{
    paths:{type:'array',items:{type:'string'},minItems:1,maxItems:5,description:'Absolute paths'},
  }},
  annotations:{readOnlyHint:true,openWorldHint:false},
}];
const instructions = 'The user reads the chat in a browser, often on a phone. Paths and links to local files do not open there. ' +
  'When they ask for a file or picture, or should see one you made, pass it to send_files.';
const secret = /(?:passw(?:or)?d|credential|secret|api[-_]?key)|^auth\.json$|^\.env|\.(?:pem|key|pfx|p12)$/i;
const size = bytes => bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';

// readGuest loads a path that only exists inside the virtual machine.
async function load(path, readGuest) {
  if (typeof path !== 'string' || path.length > 1500 || /[\x00-\x1f]/.test(path)) throw new Error('Pass absolute file paths.');
  const local = hostPath(path);
  const guest = posix.isAbsolute(local) && process.platform === 'win32';
  if (!guest && !(win32.isAbsolute(local) && /^[a-z]:/i.test(local)) && !(process.platform !== 'win32' && posix.isAbsolute(local))) {
    throw new Error('Not an absolute path: ' + path);
  }
  const name = win32.basename(local);
  if (secret.test(name)) throw new Error(name + ' looks like a credential and cannot be sent.');
  if (guest) {
    const {data,bytes} = await readGuest(local);
    if (bytes > limit) throw new Error(name + ' is ' + size(bytes) + '. The limit is ' + megabytes + '.');
    if (!data) throw new Error('File not found or empty: ' + path);
    return {type:'file',name,data};
  }
  const info = statSync(local,{throwIfNoEntry:false});
  if (!info?.isFile() || !info.size) throw new Error('File not found or empty: ' + path);
  if (info.size > limit) throw new Error(name + ' is ' + size(info.size) + '. The limit is ' + megabytes + '.');
  return {type:'file',name,data:readFileSync(local).toString('base64')};
}

// files collects what the finished reply shows. The cached copy keeps it in the session history.
export function fileSession(id, files, readGuest, folder) {
  async function call(name, args = {}) {
    if (name !== 'send_files') throw new Error('Unknown tool.');
    if (!Array.isArray(args.paths) || !args.paths.length) throw new Error('paths is required.');
    const blocks = [];
    for (const path of args.paths.slice(0,5)) blocks.push(await load(path,readGuest));
    const next = [...files];
    for (const block of blocks) {
      const count = next.length;
      replyFiles([block],next,limit);
      if (next.length === count && !next.some(file=>file.data === block.data)) {
        throw new Error('Nothing was sent. One turn can carry 5 files and ' + megabytes + ' in total, and ' + files.length + ' are already attached.');
      }
    }
    const added = next.slice(files.length);
    if (!added.length) return {content:[{type:'text',text:'Already attached to this reply.'}]};
    files.push(...added);
    const key = randomBytes(16).toString('hex');
    let marker = '';
    try {
      remember('claude',id,{key,originals:added},folder);
      marker = '\n[Relay files ' + key + ']';
    } catch { console.warn('未能缓存附件。'); }
    return {content:[{type:'text',text:'Attached to your reply: ' + added.map(file=>file.name).join(', ') + marker}]};
  }
  return message=>mcpReply(message,{name:filesServer,instructions,tools,call});
}
