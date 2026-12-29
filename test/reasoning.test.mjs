import { test } from 'node:test';
import assert from 'node:assert/strict';
import { antigravityModels, catalogModels, resolveModel } from '../desktop/clients/reasoning.mjs';

test('capabilities stay scoped to each model and defaults leave effort unspecified', () => {
  const choices = catalogModels([
    { id:'default', efforts:['medium','high'] },
    { id:'special', efforts:['low','high','xhigh','max','ultra','persistent'], account:'private' },
    { id:'plain' },
  ]);
  assert.deepEqual(resolveModel([], 'default'), { model:'default' });
  assert.deepEqual(resolveModel(choices, 'default','medium'), { model:'default', effort:'medium' });
  assert.deepEqual(resolveModel(choices, 'special','persistent'), { model:'special', effort:'persistent' });
  assert.equal(choices[1].account, undefined);
  assert.throws(() => resolveModel(choices, 'plain','high'));
  assert.throws(() => resolveModel(choices, 'default','ultra'));
  assert.throws(() => resolveModel(choices, 'special','--help'));
  assert.throws(() => resolveModel(choices, 'missing'));
});

test('Antigravity maps strength to advertised variants, retaining models without a tier', () => {
  const rows = antigravityModels('Fetching models\nalpha-high\tAlpha (High)\nalpha-low\tAlpha (Low)\nbeta\tBeta (Other)\n');
  const choices = catalogModels(rows);
  assert.equal(choices.length, 3);
  assert.deepEqual(choices[1].efforts, ['low','high']);
  assert.deepEqual(resolveModel(choices,'alpha-high','low'), { model:'alpha-low', effort:'low' });
  assert.deepEqual(resolveModel(choices,'alpha-high'), { model:'alpha-high' });
  assert.throws(() => resolveModel(choices,'alpha-high','max'));
  assert.throws(() => resolveModel(choices,'beta','low'));
});
