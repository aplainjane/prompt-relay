import test from 'node:test';
import assert from 'node:assert/strict';
import {cageQuota,codexQuota,gatewayQuota,agyQuota} from '../desktop/clients/quota.mjs';

test('Cage labels cached readings and never substitutes a check time for an observation',()=>{
  const now=Math.floor(Date.now()/1000);
  const account={id:'a',usage_status:'reported',usage_checked_at:now,
    quota:{observed_at:now,five_hour:{used_percentage:12}}};
  const body={default_account:'a',accounts:[account]};
  assert.equal(cageQuota(body).rows[0].remaining,88);
  assert.equal(cageQuota(body).stale,false);
  assert.equal(cageQuota(body,true).stale,true);
  account.quota.observed_at=now-7200;
  assert.equal(cageQuota(body).stale,true);
  assert.equal(cageQuota(body).observed,now-7200);
  account.usage_status='cached';
  account.quota.observed_at=now;
  assert.equal(cageQuota(body).stale,true);
  account.usage_status='identity_changed';
  assert.deepEqual(cageQuota(body).rows,[]);
});

test('Cage uses only the selected account and distinguishes zero from unknown',()=>{
  const account={id:'a',email:'private',quota:{five_hour:{used_percentage:0},seven_day:{used_percentage:100,resets_at:1900000000}}};
  const q=cageQuota({default_account:'a',accounts:[{id:'b'},account]});
  assert.deepEqual(q.rows.map(r=>r.remaining),[100,0]);
  assert.equal(q.rows[1].reset,1900000000);
  assert.ok(!JSON.stringify(q).includes('private'));
  assert.deepEqual(cageQuota({default_account:'auto',accounts:[account]}).rows,[]);
});

test('Codex distinguishes API balance from subscription windows',()=>{
  assert.equal(gatewayQuota({remaining:0,unit:'USD'}).rows[0].remaining,0);
  assert.deepEqual(gatewayQuota({remaining:null,unit:'USD'}).rows,[]);
  const q=codexQuota({rateLimits:{primary:{usedPercent:44,windowDurationMins:300},secondary:null}});
  assert.equal(q.rows[0].remaining,56);
  assert.equal(q.rows[0].label,'5 小时');
});

test('Antigravity needs a numeric remaining fraction',()=>{
  assert.equal(agyQuota({models:[{name:'test',quotaInfo:{remainingFraction:0.42}}]}).rows[0].remaining,42);
  assert.equal(agyQuota({models:[{name:'test'}]}).rows.length,0);
});
