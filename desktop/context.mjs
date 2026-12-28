import {open} from 'node:fs/promises';
import {basename} from 'node:path';

const count = n => Number.isSafeInteger(n) && n >= 0;

// Never use accumulated billing totals as the size of a single context.
export function windowUsage(used, limit, estimated=false) {
  if (!count(used)) return;
  return {used, ...(count(limit) && limit > 0 && {limit}), ...(estimated && {estimated:true})};
}

export function codexUsage(info) {
  return windowUsage(info?.last?.totalTokens ?? info?.last_token_usage?.total_tokens,
    info?.modelContextWindow ?? info?.model_context_window);
}

// thread/turns/list omits usage. Only inspect the tail of the rollout supplied
// by the account-filtered app-server, never a path from a browser or message.
export async function codexHistoryUsage({path,id}) {
  if (!path || !basename(path).endsWith('-'+id+'.jsonl')) return;
  let file;
  try {
    file=await open(path,'r');
    const {size}=await file.stat();
    const tail=Buffer.alloc(Math.min(size,1024*1024));
    const {bytesRead}=await file.read(tail,0,tail.length,size-tail.length);
    for (const line of tail.toString('utf8',0,bytesRead).split('\n').reverse()) {
      if (!line.includes('"token_count"') && !line.includes('"compacted"')) continue;
      let row;
      try { row=JSON.parse(line); } catch { continue; }
      if (row.type==='compacted') break;
      if (row.type==='event_msg' && row.payload?.type==='token_count') {
        const usage=codexUsage(row.payload.info);
        if (usage) return usage;
      }
    }
  } catch { /* A missing or locked rollout must not block history. */ }
  finally { await file?.close().catch(()=>{}); }
}

export function claudeUsage(usage,limit) {
  const parts=[usage?.input_tokens,usage?.cache_creation_input_tokens ?? 0,
    usage?.cache_read_input_tokens ?? 0,usage?.output_tokens ?? 0];
  if (!parts.every(count)) return;
  const used=parts.reduce((sum,n)=>sum+n,0);
  if (used) return windowUsage(used,limit ?? usage.context_window,true);
}

export function agyUsage(usage) {
  const parts=[usage?.input_tokens,usage?.cache_read_tokens ?? 0,usage?.output_tokens ?? 0];
  if (!parts.every(count)) return;
  const used=parts.reduce((sum,n)=>sum+n,0);
  if (used) return windowUsage(used,usage.context_window,true);
}
