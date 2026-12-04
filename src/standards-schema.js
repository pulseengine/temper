/**
 * Validation for config.yml `standards:`. Kept free of imports so schema.js
 * (loaded while config.js initialises) can use it without an import cycle.
 */

export const SHA_RE = /^[0-9a-f]{40}$/;

/** Config-level floor: a standards block that contradicts itself is an error. */
export function validateStandards(config = {}) {
  const errors = [];
  const s = config?.standards;
  if (s === undefined) return errors;
  if (typeof s !== 'object' || s === null) return ['standards must be an object'];
  if (!s.enabled) return errors;

  const bp = config?.branch_protection?.default || {};
  if (s.no_bypass !== false && bp.enforce_admins !== true) {
    errors.push('standards.no_bypass requires branch_protection.default.enforce_admins: true');
  }
  if (s.required_signatures !== false && bp.require_signed_commits !== true && bp.required_signatures !== true) {
    errors.push('standards.required_signatures requires branch_protection.default.require_signed_commits: true');
  }
  if (config?.settings?.merge?.allow_rebase_merge === true && s.required_signatures !== false) {
    errors.push('settings.merge.allow_rebase_merge must be false with required signatures (rebase merges land unsigned commits)');
  }
  if (s.merge_queue?.repos !== undefined && !Array.isArray(s.merge_queue.repos)) {
    errors.push('standards.merge_queue.repos must be an array');
  }
  if (s.stub_reconcile !== undefined && typeof s.stub_reconcile !== 'boolean') {
    errors.push('standards.stub_reconcile must be a boolean');
  }
  if (s.checks_app_id !== undefined && !(Number.isInteger(s.checks_app_id) && s.checks_app_id > 0)) {
    errors.push('standards.checks_app_id must be a positive integer (GitHub Actions is 15368)');
  }
  for (const [i, wf] of (s.required_workflows || []).entries()) {
    if (!wf?.name || !wf?.context || !wf?.path || !wf?.template) {
      errors.push(`standards.required_workflows[${i}] needs name, context, path and template`);
    }
    if (wf?.pin !== undefined && wf.pin !== null && !SHA_RE.test(String(wf.pin))) {
      errors.push(`standards.required_workflows[${i}].pin must be a 40-hex commit sha or null`);
    }
  }
  for (const [name, r] of Object.entries(s.repos || {})) {
    if (r?.required_checks !== undefined && !Array.isArray(r.required_checks)) {
      errors.push(`standards.repos.${name}.required_checks must be an array`);
    }
    if (r?.tag_include !== undefined && (!Array.isArray(r.tag_include) || r.tag_include.length === 0 ||
      r.tag_include.some((t) => typeof t !== 'string' || !t.startsWith('refs/tags/')))) {
      errors.push(`standards.repos.${name}.tag_include must be a non-empty array of refs/tags/ patterns`);
    }
    if (r?.required_approving_review_count !== undefined &&
      (!Number.isInteger(r.required_approving_review_count) || r.required_approving_review_count < 0 || r.required_approving_review_count > 6)) {
      errors.push(`standards.repos.${name}.required_approving_review_count must be an integer from 0 to 6`);
    }
    if (r?.report_only !== undefined && (typeof r.report_only !== 'string' || !r.report_only)) {
      errors.push(`standards.repos.${name}.report_only must be a non-empty reason string`);
    }
  }
  // Kept in step with DEVIATIONS in standards.js (no import: see the header).
  const deviations = ['enforce_admins', 'required_reviews'];
  if (s.accepted_deviations !== undefined && (!Array.isArray(s.accepted_deviations) ||
    s.accepted_deviations.some((d) => !deviations.includes(d)))) {
    errors.push(`standards.accepted_deviations must list only: ${deviations.join(', ')}`);
  }
  const tp = s.tag_protection || {};
  const tagRules = ['creation', 'update', 'deletion', 'non_fast_forward', 'required_signatures'];
  if (tp.rules !== undefined && (!Array.isArray(tp.rules) || tp.rules.length === 0 ||
    tp.rules.some((r) => !tagRules.includes(r)))) {
    errors.push(`standards.tag_protection.rules must be a non-empty list of: ${tagRules.join(', ')}`);
  }
  if (tp.bypass_actors !== undefined && (!Array.isArray(tp.bypass_actors) ||
    tp.bypass_actors.some((a) => typeof a?.actor_type !== 'string' || !a.actor_type))) {
    errors.push('standards.tag_protection.bypass_actors must be a list of {actor_type, actor_id, bypass_mode}');
  }
  if (tp.name !== undefined && (typeof tp.name !== 'string' || !tp.name)) {
    errors.push('standards.tag_protection.name must be a non-empty string');
  }
  return errors;
}

