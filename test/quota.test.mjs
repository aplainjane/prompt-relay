import test from 'node:test';
import assert from 'node:assert/strict';
import {cageQuota,codexQuota,gatewayQuota,agyQuota} from '../desktop/quota.mjs';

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
