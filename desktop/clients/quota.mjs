import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parse } from 'smol-toml';

function seconds(value) {
  const n = typeof value === 'string' ? Date.parse(value)/1000 : value;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function percent(label, used, reset) {
  if (!Number.isFinite(used) || used < 0) return [];
  return [{label, remaining:Math.max(0,Math.round((100-used)*10)/10), unit:'%', reset:seconds(reset)}];
}

function duration(n) {
  if (!Number.isFinite(n) || n <= 0) return '使用额度';
  return n % 1440 === 0 ? n/1440+' 天' : n % 60 === 0 ? n/60+' 小时' : n+' 分钟';
}

export function codexQuota(q) {
  const limits = q.rateLimitsByLimitId;
  const buckets = limits && Object.keys(limits).length ? Object.values(limits) : [q.rateLimits];
  const rows = buckets.flatMap(bucket => {
    const name = bucket?.limitName || bucket?.normalModelSlug || '';
    const prefix = name ? String(name).slice(0,64)+' · ' : '';
    return [bucket?.primary,bucket?.secondary].flatMap(w =>
      percent(prefix+duration(w?.windowDurationMins), w?.usedPercent, w?.resetsAt));
  });
  return { rows, note:q.ordinaryUsageAllowed === false ? '当前账户的常规用量已受限。' : '' };
}

export function gatewayQuota(data) {
  const rows = [];
  if (data.unit === 'USD' && Number.isFinite(data.remaining)) {
    rows.push({label:data.mode === 'quota_limited' ? '密钥额度' : '服务商余额', remaining:data.remaining, unit:'USD'});
  }
  for (const w of Array.isArray(data.rate_limits) ? data.rate_limits : []) {
    if (Number.isFinite(w?.remaining) && ['5h','1d','7d'].includes(w.window)) {
      rows.push({label:duration({'5h':300,'1d':1440,'7d':10080}[w.window]),remaining:w.remaining,unit:'USD',reset:seconds(w.resets_at)});
    }
  }
  return {rows,note:'来自当前 API 服务商，数值按服务商的计费单位显示。'};
}

// Opt-in to /v1/usage only for the exact HTTPS base URL already used by Codex.
// Never let a browser, a redirect or a different provider choose the destination.
export async function gatewayUsage(signal) {
  const base = process.env.RELAY_CODEX_USAGE_BASE;
  if (!base) return;
  const url = new URL(base);
  if (url.protocol !== 'https:' || base !== url.origin + '/v1') throw new Error();
  const config = parse(await readFile(join(process.env.CODEX_HOME || join(homedir(),'.codex'),'config.toml'),'utf8'));
  const provider = config.model_providers?.[config.model_provider];
  if (provider?.base_url?.replace(/\/$/,'') !== base || !provider.experimental_bearer_token) throw new Error();
  const res = await fetch(base+'/usage',{signal, redirect:'error',
    headers:{Authorization:'Bearer '+provider.experimental_bearer_token}});
  if (!res.ok) throw new Error();
  return gatewayQuota(await res.json());
}

export function cageQuota(body, failed = false) {
  const account = body?.accounts?.find(a => a.id && a.id === body.default_account);
  if (!account || account.usage_status === 'identity_changed') {
    return {rows:[],note:'无法确认 Cage 当前账号，请在 Cage 中检查默认账号。'};
  }
  const q = account?.quota;
  const rows = [['five_hour','5 小时'],['seven_day','7 天'],['seven_day_opus','Opus · 7 天'],['seven_day_sonnet','Sonnet · 7 天']]
    .flatMap(([k,label])=>percent(label,q?.[k]?.used_percentage,q?.[k]?.resets_at));
  const observed=seconds(q?.observed_at);
  const stale=failed || (account.usage_status && account.usage_status !== 'reported') ||
    !observed || Date.now()/1000-observed > 300;
  return {rows, observed, stale:Boolean(stale),
    note:stale ? '未取得完整的新额度，下方时间为最近上报时间，历史值仅供参考。' : '来自 Cage 默认账号，显示剩余百分比。'};
}

export function agyQuota(data) {
  const models = Array.isArray(data) ? data : data?.models ?? data?.quotas;
  const rows = (Array.isArray(models) ? models : []).flatMap(item => {
    const q = item?.quotaInfo ?? item?.quota_info ?? item;
    const f = q?.remainingFraction ?? q?.remaining_fraction;
    const label = item?.displayName ?? item?.display_name ?? item?.model ?? item?.name;
    if (!Number.isFinite(f) || f < 0 || f > 1 || typeof label !== 'string') return [];
    return percent(label.slice(0,64), (1-f)*100, q.resetTime ?? q.reset_time);
  });
  return {rows};
}
