import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadYaml } from './yaml.js';
import { isForkRepo, getDefaultBranch } from './helpers.js';
import { validateConfig } from './schema.js';
import { getLogger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MERGE_SETTINGS = {
  allow_merge_commit: false,
  allow_squash_merge: false,
  allow_rebase_merge: true,
  delete_branch_on_merge: true
};

export const DEPENDABOT_LABEL_DEFAULTS = {
  dependencies: {
    color: '0366d6',
    description: 'Dependency updates'
  },
  automation: {
    color: '0e8a16',
    description: 'Automation updates'
  }
};

const CONFIG_PATH = path.join(__dirname, '..', 'config.yml');
const LOCAL_CONFIG_PATH = path.join(__dirname, '..', 'config.local.yml');
let config = {};
let TARGET_SETTINGS = { ...DEFAULT_MERGE_SETTINGS };

/**
 * Deep-merge source into target. Objects merge recursively;
 * arrays and primitives from source replace target values.
 */
export function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const srcVal = source[key];
    const tgtVal = target[key];
    if (
      srcVal !== null &&
      typeof srcVal === 'object' &&
      !Array.isArray(srcVal) &&
      tgtVal !== null &&
      typeof tgtVal === 'object' &&
      !Array.isArray(tgtVal)
    ) {
      result[key] = deepMerge(tgtVal, srcVal);
    } else {
      result[key] = srcVal;
    }
  }
  return result;
}

const isSection = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;

// The rules branch-protection.js, rulesets.js and getRequiredSignaturesFlag read.
const PROTECTION_RULES = new Set([
  'required_status_checks', 'enforce_admins', 'required_pull_request_reviews', 'restrictions',
  'required_linear_history', 'allow_force_pushes', 'allow_deletions', 'required_conversation_resolution',
  'require_signed_commits', 'required_signatures'
]);
// The other three take a mapping or null.
const NOT_BOOLEAN = new Set(['required_status_checks', 'required_pull_request_reviews', 'restrictions']);
const isRuleSet = (v) => isSection(v) && Object.entries(v).every(([k, rule]) =>
  PROTECTION_RULES.has(k) && (NOT_BOOLEAN.has(k) ? rule === null || (typeof rule === 'object' && !Array.isArray(rule)) : typeof rule === 'boolean'));
const isEmptyMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;

/**
 * Why a parsed configuration cannot be acted on, or null (REQ-067).
 * branch_protection is either one flat rule set, or rule sets per branch with
 * a `default` or `main` for every other branch. A misspelt or empty entry is
 * refused, because GitHub would get the weakest value for the missing rule.
 */
function findProblem(cfg) {
  if (!isSection(cfg)) return 'the configuration is empty or not a mapping';
  if (!isSection(cfg.branch_protection)) return 'the configuration has no branch_protection section';
  const { fork_overrides: forks, ...sets } = cfg.branch_protection;
  if (forks !== undefined && forks !== null && !isEmptyMapping(forks) && !isRuleSet(forks)) return 'the configuration has invalid branch_protection.fork_overrides';
  if (isRuleSet(sets)) return null;
  if (!('default' in sets) && !('main' in sets)) return 'the configuration has no default branch_protection rules';
  if (!Object.values(sets).every(isRuleSet)) return 'the configuration has an empty or unknown branch_protection entry';
  return null;
}

// Set by every load. While it is not null temper changes nothing: the webhook
// handlers, the scheduler, the dashboard actions and the shared write
// functions all check it, and app.js keeps calling retryConfig().
let problem = null;
let source = {};

// A retry waits until the files have been left alone this long, so that it
// does not take a file an editor or a copy is still writing.
const QUIET_MS = 2000;
function stillChanging({ configPath, localPath }) {
  return [configPath, localPath].some((file) => {
    try {
      return Math.abs(Date.now() - fs.statSync(file).mtimeMs) < QUIET_MS;
    } catch {
      return false; // missing or not accessible: loadConfig reports it
    }
  });
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function loadConfig({ configPath = CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  source = { configPath, localPath };
  try {
    let next = loadYaml(fs.readFileSync(configPath, 'utf8'));

    const localText = readIfPresent(localPath);
    if (localText !== null) {
      const local = loadYaml(localText) ?? {};
      if (typeof local !== 'object' || Array.isArray(local)) throw new Error('config.local.yml is not a mapping');
      if (isSection(next)) next = deepMerge(next, local);
      getLogger().info('Merged local overrides from config.local.yml');
    }
    problem = findProblem(next);
    config = problem ? {} : next;
    const validation = problem ? { valid: true } : validateConfig(config);
    if (!validation.valid) {
      getLogger().warn({ errors: validation.errors }, 'Config validation warnings');
    }
  } catch (error) {
    getLogger().error({ err: error }, 'Error loading the configuration');
    problem = 'the configuration cannot be read';
    config = {};
  }

  TARGET_SETTINGS = config.settings?.merge || { ...DEFAULT_MERGE_SETTINGS };
  if (problem) {
    getLogger().error({ problem }, 'Configuration unusable: temper changes nothing until it is repaired');
    return;
  }
  getLogger().info('Configuration loaded from config.yml');
}

/** Why temper must change nothing right now, or null. Safe to show. */
export function configProblem() {
  return problem;
}

/** Reload an unusable configuration; a usable one is left alone. True when usable. */
export function retryConfig() {
  if (problem && !stillChanging(source)) loadConfig(source);
  return problem === null;
}

/** Throws while the configuration is unusable. */
export function assertConfigUsable() {
  if (problem) throw new Error(`Nothing changed: ${problem}`);
}

loadConfig();

export function getConfig() {
  return config;
}

export function getTargetSettings() {
  return TARGET_SETTINGS;
}

/** Replace config and TARGET_SETTINGS for testing purposes; counts as usable. */
export function _setConfigForTesting(newConfig) {
  problem = null;
  config = newConfig;
  TARGET_SETTINGS = newConfig?.settings?.merge || { ...DEFAULT_MERGE_SETTINGS };
}

export function getMergeSettings(repoInfo) {
  if (isForkRepo(repoInfo) && config?.forks?.merge) {
    return {
      ...TARGET_SETTINGS,
      ...config.forks.merge
    };
  }

  return TARGET_SETTINGS;
}

export function getBranchProtectionConfig(repoInfo) {
  const defaultBranch = getDefaultBranch(repoInfo);
  const protection = config?.branch_protection || {};

  const baseConfig =
    protection[defaultBranch] ||
    protection.default ||
    protection.main ||
    protection;

  if (isForkRepo(repoInfo) && protection.fork_overrides) {
    return {
      ...baseConfig,
      ...protection.fork_overrides
    };
  }

  return baseConfig;
}

export function mergePullRequestRules(protectionConfig = {}) {
  if (!config?.pull_request_rules) {
    return protectionConfig;
  }

  const merged = { ...protectionConfig };

  if (protectionConfig.required_pull_request_reviews !== null) {
    merged.required_pull_request_reviews = {
      required_approving_review_count: config.pull_request_rules.required_approving_reviews,
      dismiss_stale_reviews: config.pull_request_rules.dismiss_stale_reviews,
      require_code_owner_reviews: config.pull_request_rules.require_code_owner_reviews,
      require_last_push_approval: config.pull_request_rules.require_last_push_approval
    };
  }

  if (protectionConfig.required_status_checks !== null) {
    merged.required_status_checks = {
      strict: true,
      contexts: config.pull_request_rules.required_status_checks || []
    };
  }

  return merged;
}

export function getRulesetConfig() {
  return config?.rulesets || { enabled: false };
}

export function getControllerRepoConfig() {
  return config?.controller_repo || { enabled: false };
}

export function getChatopsRepoConfig() {
  return config?.chatops_repo || { enabled: false };
}

/**
 * Returns true when `<owner>/<repo>` is a control-surface repo owned by
 * Temper itself (the chatops admin repo or the issue-form controller).
 * These repos are *not* org code; they're meta. They should be skipped by
 * `configureRepository` and `synchronizeAllRepositories` to avoid:
 *   - branch-protection 403s (private repos on free plans)
 *   - dependabot/template noise on a repo with no code
 *   - the bot configuring itself into a corner
 */
export function isControlSurfaceRepo(fullName) {
  if (typeof fullName !== 'string') return false;
  const chatops = config?.chatops_repo;
  const ctrl = config?.controller_repo;
  if (chatops?.enabled && chatops?.repo === fullName) return true;
  if (ctrl?.enabled && ctrl?.repo === fullName) return true;
  return false;
}

export function getRequiredSignaturesFlag(protectionConfig = {}) {
  if (typeof protectionConfig.require_signed_commits === 'boolean') {
    return protectionConfig.require_signed_commits;
  }
  if (typeof protectionConfig.required_signatures === 'boolean') {
    return protectionConfig.required_signatures;
  }
  return null;
}

export function getDependabotLabels(dependabotConfig = {}) {
  if (!dependabotConfig || !Array.isArray(dependabotConfig.updates)) {
    return [];
  }

  const labels = new Set();
  dependabotConfig.updates.forEach((update) => {
    if (Array.isArray(update.labels)) {
      update.labels.forEach((label) => labels.add(label));
    }
  });

  return Array.from(labels);
}

export function getTargetIssueLabels() {
  const baseLabels = Array.isArray(config?.issue_labels) ? [...config.issue_labels] : [];
  const dependabotLabels = getDependabotLabels(config?.dependabot);
  const genLabels = config?.dependabot_generation?.default_labels || [];
  const allDependabotLabels = [...new Set([...dependabotLabels, ...genLabels])];

  const existingNames = new Set(baseLabels.map((label) => label.name));
  allDependabotLabels.forEach((labelName) => {
    if (!existingNames.has(labelName)) {
      const defaults = DEPENDABOT_LABEL_DEFAULTS[labelName] || {
        color: 'ededed',
        description: 'Automated label'
      };
      baseLabels.push({
        name: labelName,
        color: defaults.color,
        description: defaults.description
      });
    }
  });

  return baseLabels;
}
