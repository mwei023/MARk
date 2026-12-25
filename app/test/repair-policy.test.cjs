require('ts-node/register/transpile-only');

const test = require('node:test');
const assert = require('node:assert/strict');
const { enabledAutoFixRules, isAutoFixRuleEnabled } = require('../src/agents/repair-policy');

test('automatic repairs are disabled by default', () => {
  assert.deepEqual([...enabledAutoFixRules('')], []);
  assert.equal(isAutoFixRuleEnabled('alsa_ci_dependency', ''), false);
});

test('only explicitly enabled supported repair rules are allowed', () => {
  assert.deepEqual([...enabledAutoFixRules('unknown_rule, alsa_ci_dependency')], ['alsa_ci_dependency']);
  assert.equal(isAutoFixRuleEnabled('alsa_ci_dependency', 'alsa_ci_dependency'), true);
  assert.equal(isAutoFixRuleEnabled('test_failure', 'test_failure'), false);
});
