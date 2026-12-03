import { loadYaml, dumpYaml } from './yaml.js';
import { getConfig, getDependabotLabels } from './config.js';
import { getLogger } from './logger.js';
import { upsertRepoFile, createConfigurationPR } from './github-api.js';
import { detectEcosystems } from './ecosystem-detector.js';
import { callLocalAI } from './ai-review.js';

/**
 * Recursively sort object keys so two structurally identical configs serialize
 * to identical JSON regardless of key insertion order. Arrays preserve element
 * order (intentional — dependabot.yml `updates`, `labels`, `allow`/`ignore`
 * lists are order-sensitive). Primitives pass through.
 *
 * @param {*} value
 * @returns {*}
 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonicalize(value[k]);
    return out;
  }
  return value;
}

/** Key-order-independent deep equal for plain JSON-like configs. */
function configsEqual(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function extractLabelsFromConfig(dependabotConfig) {
  if (!dependabotConfig?.updates) return [];
  const labels = new Set();
  for (const update of dependabotConfig.updates) {
    if (Array.isArray(update.labels)) {
      update.labels.forEach((l) => labels.add(l));
    }
  }
  return [...labels];
}

const DEPENDABOT_PATH = '.github/dependabot.yml';

/**
 * Does the repository already have a dependabot.yml? A 404 is the only answer
 * that means no; any other failure is thrown, because it says nothing about
 * whether the file exists.
 */
async function dependabotConfigExists(octokit, owner, repo) {
  try {
    await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
      owner,
      repo,
      path: DEPENDABOT_PATH
    });
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

/**
 * Write a dependabot.yml — but only where the repository has none.
 *
 * An existing file is the repository's own and is never overwritten, by any
 * caller. It encodes what temper cannot know: which updates to group, which
 * paths PR CI never exercises, which majors to hold (maintainer decision,
 * temper#71). This is decided here, once, rather than at each caller, so that
 * no path — /configure-repo, /generate-dependabot, the scheduler — can differ.
 *
 * @returns {Promise<{applied: boolean, reason: string}>}
 */
async function applyDependabotConfig(octokit, owner, repo, dependabotConfig) {
  const config = getConfig();

  try {
    if (await dependabotConfigExists(octokit, owner, repo)) {
      const reason = `${owner}/${repo} already has ${DEPENDABOT_PATH}; it is the repository's own and temper does not overwrite it`;
      getLogger().info(reason);
      return { applied: false, reason };
    }

    getLogger().info(`Applying Dependabot configuration to ${owner}/${repo}`);

    const usePR = config.change_strategy?.use_pull_requests || false;
    // noRefs: true inlines repeated structures (e.g. shared `labels` arrays)
    // instead of emitting YAML anchors (`&ref_0` / `*ref_0`) that GitHub's
    // dependabot.yml parser rejects.
    const yamlContent = dumpYaml(dependabotConfig, { noRefs: true });

    if (usePR) {
      await createConfigurationPR(
        octokit,
        owner,
        repo,
        '.github/dependabot.yml',
        yamlContent,
        'Update Dependabot configuration'
      );
    } else {
      await upsertRepoFile(
        octokit,
        owner,
        repo,
        '.github/dependabot.yml',
        yamlContent,
        'Add/Update Dependabot configuration'
      );
    }

    getLogger().info(`✅ Applied Dependabot configuration to ${owner}/${repo}`);
    return { applied: true, reason: `created ${DEPENDABOT_PATH}` };
  } catch (error) {
    getLogger().error(
      `❌ Error applying Dependabot configuration to ${owner}/${repo}:`,
      error.message
    );
    throw error;
  }
}

async function checkExistingDependabotConfig(octokit, owner, repo) {
  const config = getConfig();

  try {
    getLogger().info(`Checking existing Dependabot configuration for ${owner}/${repo}`);

    try {
      const dependabotResponse = await octokit.request(
        'GET /repos/{owner}/{repo}/contents/.github/dependabot.yml',
        { owner, repo, path: '.github/dependabot.yml' }
      );

      const currentConfig = loadYaml(
        Buffer.from(dependabotResponse.data.content, 'base64').toString('utf8')
      );
      const targetConfig = config.dependabot;
      const expectedLabels = getDependabotLabels(currentConfig);
      const fallbackLabels = getDependabotLabels(targetConfig);
      const labelsToCheck = expectedLabels.length > 0 ? expectedLabels : fallbackLabels;

      const issues = await octokit.paginate('GET /repos/{owner}/{repo}/issues', {
        owner,
        repo,
        state: 'open',
        creator: 'dependabot[bot]',
        per_page: 100
      });

      const dependabotPRs = issues.filter((issue) => issue.pull_request);
      const labelIssues = [];

      dependabotPRs.forEach((pr) => {
        const missingLabels = labelsToCheck.filter(
          (label) => !pr.labels.some((existing) => existing.name === label)
        );

        if (missingLabels.length > 0) {
          labelIssues.push({
            number: pr.number,
            missingLabels
          });
        }
      });

      return {
        exists: true,
        currentConfig,
        matchesTarget: configsEqual(currentConfig, targetConfig),
        labelIssues,
        dependabotPRCount: dependabotPRs.length
      };
    } catch (error) {
      if (error.status === 404) {
        return {
          exists: false,
          currentConfig: null,
          matchesTarget: false,
          labelIssues: [],
          dependabotPRCount: 0
        };
      }
      throw error;
    }
  } catch (error) {
    getLogger().error(`❌ Error checking existing Dependabot configuration:`, error.message);
    throw error;
  }
}

async function fixDependabotPRLabels(octokit, owner, repo, labelIssues) {
  try {
    getLogger().info(`Fixing labels for ${labelIssues.length} Dependabot PRs in ${owner}/${repo}`);

    for (const issue of labelIssues) {
      await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
        owner,
        repo,
        issue_number: issue.number,
        labels: issue.missingLabels
      });
      getLogger().info(
        `✅ Added missing labels to PR #${issue.number}: ${issue.missingLabels.join(', ')}`
      );
    }

    return { success: true, fixedIssues: labelIssues.length };
  } catch (error) {
    getLogger().error(`❌ Error fixing Dependabot PR labels:`, error.message);
    throw error;
  }
}

async function checkDependabotConfiguration(octokit, owner, repo) {
  const config = getConfig();

  try {
    getLogger().info(`Checking Dependabot configuration for ${owner}/${repo}`);

    try {
      const dependabotResponse = await octokit.request(
        'GET /repos/{owner}/{repo}/contents/.github/dependabot.yml',
        { owner, repo, path: '.github/dependabot.yml' }
      );

      const currentConfig = loadYaml(
        Buffer.from(dependabotResponse.data.content, 'base64').toString('utf8')
      );
      const targetConfig = config.dependabot;

      const dependabotCheck = await checkExistingDependabotConfig(octokit, owner, repo);

      let report = `## Dependabot Configuration Check for ${owner}/${repo}\n\n`;

      if (!currentConfig) {
        report += '❌ No Dependabot configuration found. Target configuration should be applied.\n';
      } else {
        report += '### Current Configuration\n';
        report += '```yaml\n';
        report += dumpYaml(currentConfig) + '\n';
        report += '```\n\n';

        report += '### Target Configuration\n';
        report += '```yaml\n';
        report += dumpYaml(targetConfig) + '\n';
        report += '```\n\n';

        if (configsEqual(currentConfig, targetConfig)) {
          report += '✅ Dependabot configuration matches target!\n';
        } else {
          report +=
            '⚠️  Dependabot configuration differs from target. Consider running /configure-repo to update.\n';
        }
      }

      report += '\n### Dependabot PR Label Analysis\n';
      if (dependabotCheck.labelIssues.length > 0) {
        report += `⚠️  Found ${dependabotCheck.labelIssues.length} Dependabot PRs with missing labels:\n`;
        dependabotCheck.labelIssues.forEach((issue) => {
          report += `- PR #${issue.number}: Missing labels: ${issue.missingLabels.join(', ')}\n`;
        });
        report += '\nRun `/fix-dependabot-labels` to automatically fix these issues.\n';
      } else {
        report += '✅ All Dependabot PRs have correct labels.\n';
      }

      return report;
    } catch (error) {
      if (error.status === 404) {
        return `❌ No Dependabot configuration found in ${owner}/${repo}. Target configuration should be applied.`;
      }
      throw error;
    }
  } catch (error) {
    getLogger().error(
      `❌ Error checking Dependabot configuration for ${owner}/${repo}:`,
      error.message
    );
    return `❌ Error checking Dependabot configuration: ${error.message}`;
  }
}

/**
 * Build a dependabot.yml config object from detected ecosystems.
 * @param {Array<{ecosystem: string, directory: string}>} ecosystems
 * @param {object} [genConfig] - dependabot_generation config section
 * @returns {object} dependabot config {version: 2, updates: [...]}
 */
function buildDependabotYaml(ecosystems, genConfig = {}) {
  const schedule = genConfig.default_schedule || 'weekly';
  const labels = genConfig.default_labels || ['dependencies'];
  const prLimit = genConfig.open_pull_requests_limit;
  const cooldownDays = genConfig.cooldown_days;
  const scheduleTime = genConfig.schedule_time;
  const scheduleTimezone = genConfig.schedule_timezone;

  // dependabot.yml has no top-level groups: (its validator rejects it); groups
  // is a per-entry key, and its patterns are globs on the dependency name. So
  // each standard group rides on the entries of the ecosystem it belongs to.
  // Version-locked families (wasm-tools, wasmtime) and the action pins each
  // land as one PR per entry instead of one PR per dependency.
  const groupsByEcosystem = {
    cargo: {
      'wasm-tools-family': {
        patterns: [
          'wasmparser',
          'wasm-encoder',
          'wasmprinter',
          'wit-component',
          'wit-parser',
          'wasm-metadata',
          'wat',
          'walrus'
        ]
      },
      wasmtime: { patterns: ['wasmtime', 'wasmtime-*'] }
    },
    'github-actions': {
      'github-actions-all': { patterns: ['*'] }
    }
  };

  // One entry per ecosystem, its directories in one `directories:` list, so a
  // release opens one grouped PR and not one per directory (fleet template,
  // pulseengine/rivet .github/dependabot.yml). Lockstep groups come first
  // because Dependabot puts a dependency in the FIRST group it matches; then
  // one minor-patch group. Majors stay ungrouped, one PR each.
  const dirsByEcosystem = new Map();
  for (const { ecosystem, directory } of ecosystems) {
    if (!dirsByEcosystem.has(ecosystem)) dirsByEcosystem.set(ecosystem, []);
    const dirs = dirsByEcosystem.get(ecosystem);
    if (!dirs.includes(directory)) dirs.push(directory);
  }

  const updates = [...dirsByEcosystem].map(([ecosystem, dirs]) => {
    const entry = { 'package-ecosystem': ecosystem };
    if (dirs.length === 1) entry.directory = dirs[0];
    else entry.directories = dirs;
    entry.schedule = { interval: schedule };
    if (scheduleTime !== undefined) entry.schedule.time = scheduleTime;
    if (scheduleTimezone !== undefined) entry.schedule.timezone = scheduleTimezone;
    if (prLimit !== undefined) entry['open-pull-requests-limit'] = prLimit;
    if (cooldownDays !== undefined) entry.cooldown = { 'default-days': cooldownDays };
    entry.labels = labels;
    const groups = { ...(groupsByEcosystem[ecosystem] || {}) };
    if (!groups['github-actions-all']) {
      groups['minor-patch'] = { 'update-types': ['minor', 'patch'] };
    }
    entry.groups = groups;
    return entry;
  });

  return { version: 2, updates };
}

/**
 * Use AI to enhance a heuristic dependabot config (schedules, grouping).
 * Falls back to the base config on any failure.
 * @param {object} baseConfig - heuristic dependabot config
 * @param {string[]} filePaths - repo file tree for context
 * @param {object} aiConfig - ai_review config section
 * @returns {Promise<object>} enhanced or original config
 */
async function enhanceDependabotWithAI(baseConfig, filePaths, aiConfig) {
  try {
    const systemPrompt =
      'You are a Dependabot configuration expert. Given a base dependabot.yml and the repository file tree, ' +
      'improve the configuration with better schedules, grouping strategies, and ignore patterns. ' +
      'Return ONLY valid YAML for a dependabot.yml file (version 2). Do not include markdown fences.';

    const userPrompt =
      `Base dependabot.yml:\n${dumpYaml(baseConfig)}\n\n` +
      `Repository files (sample):\n${filePaths.slice(0, 200).join('\n')}`;

    const response = await callLocalAI(
      aiConfig.endpoint,
      aiConfig.model || 'local-model',
      systemPrompt,
      userPrompt,
      { maxTokens: 2000, temperature: 0.2, timeout: aiConfig.timeout || 60000 }
    );

    if (!response || !response.trim()) {
      getLogger().warn('AI returned empty response for dependabot enhancement, using heuristic');
      return baseConfig;
    }

    const enhanced = loadYaml(response);

    // Validate: must be version 2 with updates array
    if (!enhanced || enhanced.version !== 2 || !Array.isArray(enhanced.updates)) {
      getLogger().warn('AI returned invalid dependabot config, using heuristic');
      return baseConfig;
    }

    // Validate ecosystem values
    const validEcosystems = new Set([
      'npm', 'gomod', 'cargo', 'bundler', 'pip', 'maven', 'gradle',
      'composer', 'docker', 'github-actions', 'mix', 'pub', 'nuget',
      'terraform', 'elm', 'gitsubmodule', 'hex', 'swift'
    ]);
    for (const update of enhanced.updates) {
      if (!validEcosystems.has(update['package-ecosystem'])) {
        getLogger().warn(
          { ecosystem: update['package-ecosystem'] },
          'AI returned unknown ecosystem, using heuristic'
        );
        return baseConfig;
      }
    }

    return enhanced;
  } catch (error) {
    getLogger().warn({ err: error.message }, 'AI enhancement failed, using heuristic config');
    return baseConfig;
  }
}

/**
 * Generate a tailored dependabot.yml for a repository.
 * Fetches the file tree, detects ecosystems, builds config, optionally enhances with AI.
 * @param {object} octokit
 * @param {string} owner
 * @param {string} repo
 * @param {string} defaultBranch
 * @returns {Promise<{config: object|null, ecosystems: Array, report: string}>}
 */
async function generateDependabotConfig(octokit, owner, repo, defaultBranch) {
  const appConfig = getConfig();
  const genConfig = appConfig.dependabot_generation || {};

  try {
    getLogger().info(`Generating Dependabot config for ${owner}/${repo}`);

    // Fetch the full file tree
    const treeResponse = await octokit.request(
      'GET /repos/{owner}/{repo}/git/trees/{tree_sha}',
      { owner, repo, tree_sha: defaultBranch, recursive: '1' }
    );

    const filePaths = (treeResponse.data.tree || [])
      .filter(item => item.type === 'blob')
      .map(item => item.path);

    // A fork mirrors its upstream outside .github/ (mirror release guards
    // refuse a tag otherwise), so it gets github-actions only: a package
    // ecosystem would open PRs that change the mirrored tree.
    const { data: repoInfo } = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
    const fork = repoInfo?.fork === true;

    // Detect ecosystems
    const ecosystems = detectEcosystems(filePaths, {
      maxDirectoriesPerEcosystem: genConfig.max_directories_per_ecosystem || 5
    }).filter(e => !fork || e.ecosystem === 'github-actions');

    if (ecosystems.length === 0) {
      getLogger().info(`No package ecosystems detected in ${owner}/${repo}${fork ? ' (fork: github-actions only)' : ''}`);
      return { config: null, ecosystems: [], report: 'No package ecosystems detected.' };
    }

    // Build heuristic config
    let config = buildDependabotYaml(ecosystems, genConfig);

    // Optionally enhance with AI (never on a fork: it could add ecosystems back)
    const aiConfig = appConfig.ai_review;
    if (!fork && genConfig.ai_enhance && aiConfig?.enabled && aiConfig?.endpoint) {
      config = await enhanceDependabotWithAI(config, filePaths, aiConfig);
    }

    const ecosystemList = ecosystems.map(e => `${e.ecosystem} (${e.directory})`).join(', ');
    const report = `Detected ${ecosystems.length} ecosystem(s): ${ecosystemList}`;
    getLogger().info(`Generated Dependabot config for ${owner}/${repo}: ${ecosystemList}`);

    return { config, ecosystems, report };
  } catch (error) {
    getLogger().error(`Error generating Dependabot config for ${owner}/${repo}:`, error.message);
    throw error;
  }
}

export {
  applyDependabotConfig,
  checkExistingDependabotConfig,
  extractLabelsFromConfig,
  fixDependabotPRLabels,
  checkDependabotConfiguration,
  generateDependabotConfig,
  buildDependabotYaml,
  enhanceDependabotWithAI
};
