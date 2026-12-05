/**
 * Auto-apply after a report sweep (owner, 2026-12-02, step 0 option ii): the
 * standards' auto fixes are written after each sweep, but only on the repos in
 * `report.auto_apply.repos`. The list grows batch by batch, each batch on the
 * owner's go. Every other repo stays read-only until a sync.
 *
 * It runs the same enforceStandards a sync runs, minus the required-workflow
 * stub PRs: those roll out by sync, pilot first, in their own batches. Held,
 * fork, archived and unenforceable repos get no writes (enforceStandards
 * returns early for any scope other than `enforced`).
 */

import { getLogger } from './logger.js';
import { getBranchProtectionConfig, mergePullRequestRules } from './config.js';
import { fetchSnapshot, enforceStandards, getStandards } from './standards.js';

export function autoApplySettings(config) {
  const a = config?.report?.auto_apply || {};
  return {
    enabled: a.enabled === true,
    repos: Array.isArray(a.repos) ? a.repos.filter((s) => typeof s === 'string') : []
  };
}

/**
 * @param {string[]} swept - names of the repos the sweep reported on; a listed
 *   repo outside it (archived, control surface, renamed, a typo) is skipped
 * @returns {Promise<object[]>} one result per listed repo
 */
export async function autoApply(octokit, org, swept, config, { fetch = fetchSnapshot, enforce = enforceStandards } = {}) {
  const settings = autoApplySettings(config);
  if (!settings.enabled || settings.repos.length === 0) return [];
  const std = getStandards(config);
  if (!std.enabled || !config?.branch_protection) {
    getLogger().warn('auto-apply: standards or branch_protection off; nothing applied');
    return [];
  }
  const stdForRun = { ...std, required_workflows: [] };
  const known = new Set(swept);
  const results = [];
  for (const repo of settings.repos) {
    if (!known.has(repo)) {
      getLogger().warn({ repo }, 'auto-apply: listed repo is not a sync target; skipped');
      results.push({ repo, action: 'skipped' });
      continue;
    }
    try {
      const snap = await fetch(octokit, org, repo);
      if (snap.repo?.status !== 200) throw new Error(`repo unreadable (${snap.repo?.status})`);
      const protectionConfig = mergePullRequestRules(getBranchProtectionConfig(snap.repo.body) || {});
      const { evaluation, actions } = await enforce(octokit, org, protectionConfig, snap, stdForRun, {});
      getLogger().info({ repo, scope: evaluation.scope, actions }, 'auto-apply: done');
      results.push({ repo, action: actions.length ? 'applied' : 'unchanged', scope: evaluation.scope, actions });
    } catch (err) {
      getLogger().error({ repo, err: err.message }, 'auto-apply: failed');
      results.push({ repo, action: 'failed' });
    }
  }
  return results;
}
