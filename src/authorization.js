// Who may command temper (REQ-022, SC-004). Every answer fails closed: a
// missing, empty or malformed allowlist admits nobody. An unusable config.yml
// is refused earlier (config.js, REQ-067) and reads as {} here.

/**
 * The usable command allowlist, or null. Only a non-empty list of non-blank
 * strings is usable: String.prototype.includes on a bare "avrabe" would admit
 * every login that is a substring of it.
 */
export function commandAllowlist(config) {
  const users = config?.allowed_command_users;
  if (!Array.isArray(users) || users.length === 0) return null;
  if (!users.every((u) => typeof u === 'string' && u.trim() !== '')) return null;
  return users;
}

/**
 * Whether `login` may run commands: {ok, reason}. `reason` is safe to post.
 * Organization membership is a second, separate check.
 */
export function authorizeCommandUser(config, login) {
  const users = commandAllowlist(config);
  if (!users) return { ok: false, reason: 'no usable allowed_command_users list is configured' };
  if (typeof login !== 'string' || !users.includes(login)) {
    return { ok: false, reason: `allowed users: ${users.join(', ')}` };
  }
  return { ok: true, reason: null };
}

/**
 * Whether a webhook user object is the GitHub App `slug`. A person can register
 * the login "thrum" but never one with brackets, and never the account type
 * Bot. App slugs are unique on GitHub, so "<slug>[bot]" with type Bot names one
 * App; the pull_request payload carries no app id to compare.
 */
export function isAppBot(user, slug) {
  return user?.type === 'Bot' && typeof slug === 'string' && slug !== '' && user.login === `${slug}[bot]`;
}

/** Whether a webhook user is one of the Apps named in auto_merge.on_bot_users. */
export function isConfiguredBot(user, slugs) {
  return Array.isArray(slugs) && slugs.some((s) => isAppBot(user, s));
}
