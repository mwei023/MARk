const supportedAutoFixRules = new Set(['alsa_ci_dependency']);

/** Auto-fixes stay disabled unless an operator explicitly enables a supported rule. */
export function enabledAutoFixRules(config = process.env.MARK_AUTO_FIX_RULES ?? ''): Set<string> {
  return new Set(config.split(',').map(rule => rule.trim()).filter(rule => supportedAutoFixRules.has(rule)));
}

export function isAutoFixRuleEnabled(rule: string, config = process.env.MARK_AUTO_FIX_RULES ?? ''): boolean {
  return enabledAutoFixRules(config).has(rule);
}
