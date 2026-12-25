<div align="center">

# Temper

<sup>GitHub App that hardens repositories to organizational standards</sup>

&nbsp;

![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=node.js&logoColor=white&labelColor=1a1b27)
![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square&labelColor=1a1b27)

&nbsp;

![Dashboard](docs/screenshots/dashboard.jpeg)

</div>

&nbsp;

A Probot v14 GitHub App that automatically configures repositories to match
organization standards. It enforces merge settings, branch protection rules,
issue labels, PR/issue templates, CODEOWNERS, Dependabot configuration,
signed-commit merge strategies, and AI-powered PR reviews — across every
repository in your GitHub organization.

> [!NOTE]
> Part of the PulseEngine toolchain. Enforces PulseEngine organizational standards across all repositories.

## Features

- **Auto-configure new repositories** — applies full configuration on `repository.created` events
- **Branch protection** — enforces required reviews, status checks, signed commits, and linear history
- **Issue labels** — synchronizes a standard label set (create, update, delete) across all repos
- **PR and issue templates** — pushes PR templates, issue templates, and CODEOWNERS into target repos
- **Dependabot configuration** — applies `dependabot.yml` and fixes missing PR labels
- **Signed-commit merge strategy** — temporarily enables merge commits to preserve GPG signatures, then auto-reverts
- **AI-powered PR review** — sends diffs to a local OpenAI-compatible endpoint with smart file prioritization (source code first, lockfiles/generated files excluded) and stale review superseding on force-push
- **Auto-merge for bots** — automatically enables auto-merge on Dependabot and configured bot PRs
- **Organization-wide sync** — bulk-apply configuration to every repo in the org
- **ChatOps commands** — 9 slash commands for on-demand configuration and diagnostics
- **Fork-aware settings** — separate merge and branch-protection overrides for forked repositories
- **PR-based changes** — optionally applies file changes via pull requests instead of direct commits
- **Idempotent webhook processing** — deduplicates delivery IDs to prevent duplicate work
- **Retry with backoff** — exponential backoff with jitter for transient GitHub API errors

## Dashboard

Temper includes a built-in operations dashboard for monitoring compliance and
activity across your organization. The dashboard provides:

- Organization-wide compliance score with per-repo breakdown
- Repository health cards — branch protection, signed commits, CI status, merge settings, labels
- Active pull request tracker with check status, labels, and age
- Signal feed for real-time webhook events and configuration drift

Access the dashboard at `/dashboard` when running with the standalone HTTP handler.

## Quick Start

1. **Register a GitHub App** at `https://github.com/settings/apps/new` with
   repository (Contents, Issues, Pull Requests, Metadata) and organization
   (Members, Metadata) permissions. Subscribe to `repository`, `issue_comment`,
   and `pull_request` events.

2. **Clone and bootstrap:**

   ```bash
   git clone https://github.com/pulseengine/temper.git
   cd temper
   npm install
   npm run setup    # interactive wizard to configure org, username, email
   ```

   Or non-interactively:

   ```bash
   npm run setup -- --org myorg --user myuser --email me@example.com
   ```

3. **Configure environment variables:**

   ```bash
   cp .env.example .env
   # Edit .env with your GitHub App credentials (APP_ID, PRIVATE_KEY, WEBHOOK_SECRET)
   ```

4. **Run:**

   ```bash
   npm start        # production
   npm run dev      # development (auto-reload via nodemon)
   ```

   The server listens on port 3000 (configurable via `PORT`) and exposes
   `POST /api/github/webhooks`, `GET /health`, and `GET /webhook`.

## ChatOps Commands

Comment on any issue or pull request to trigger a command. The commenter must
be listed in `allowed_command_users` and be an organization member; without a
usable list nobody can.

temper changes nothing while `config.yml` cannot be read, is empty, or has no
default `branch_protection` rules: `GET /health` then answers 503 with the
reason, and temper reloads the file every minute until it is repaired.

| Command | Description |
|---------|-------------|
| `/configure-repo` | Apply full repository configuration (merge settings, branch protection, labels, templates, Dependabot) |
| `/sync-all-repos` | Synchronize configuration across all repositories in the organization |
| `/check-config` | Generate a configuration report for the current repository |
| `/check-dependabot` | Check Dependabot configuration and PR label compliance |
| `/fix-dependabot-labels` | Add missing labels to open Dependabot PRs |
| `/analyze-org` | Generate a full organization analysis report (creates a new issue) |
| `/check-merge-strategy` | Analyze a PR's merge strategy and signed-commit status |
| `/allow-merge-commit` | Temporarily enable merge commits for signed-commit preservation (admin-only, auto-reverts after timeout) |
| `/review-pr` | Trigger an AI-powered code review (requires `ai_review.enabled: true`; PR only) |

## Configuration

All behavior is controlled by [`config.yml`](config.yml). Key sections:

| Section | Purpose |
|---------|---------|
| `organization` | Target GitHub organization |
| `settings.merge` | Default merge strategy (rebase-only by default) |
| `forks.merge` | Overridden merge settings for forked repos |
| `branch_protection` | Branch protection rules and fork overrides |
| `issue_labels` | Standard labels to synchronize |
| `pull_request_rules` | Required reviews, status checks |
| `signed_commit_strategy` | Merge-commit override for signed commits |
| `dependabot` | Dependabot v2 configuration to push to repos |
| `change_strategy` | PR-based vs. direct-commit change application |
| `templates` / `codeowners` | PR/issue templates and CODEOWNERS paths |
| `ai_review` | AI review endpoint, model, prompt, and limits |
| `auto_merge` | Auto-merge rules for Dependabot and bot PRs |
| `standards` | The org floor: binding required checks, no admin bypass, signed commits, update-branch settings, release-tag rulesets, required workflows (hostname-scan), per-repo check overrides |

See the file itself for the full schema and defaults.

### Dry-run before any sync

`node scripts/cli.js plan` reports, per repo, the drift from `standards` and
the exact writes a sync would send — and sends none of them. It runs temper's
real apply code against an octokit that passes reads through (throttled to
1 req/s, `--cache DIR` to persist them) and records every write. A plain
token is enough: `GITHUB_TOKEN=$(gh auth token) node scripts/cli.js plan --repo kiln`.
`node scripts/cli.js audit --snapshots DIR` evaluates a saved sweep offline.
Where a sync would refuse a repository, the plan prints `ERROR` (with
`--only`, `not planned`) and the reason, and exits 1. Reading bypass actors needs a token with admin access.
Lines that start with `!!` come first: repositories whose default branch has no
protection, could not be read, or lacks a basic rule (deletion, force push,
signatures, pull request), forks and `report_only` repositories included.
If GitHub's answers contradict each other, a protected branch can be listed
there too; look at the repository's rules before you act on such a line.

### Retiring or renaming a required check

temper never removes a required check. A person retires one in two steps:

1. If `config.yml` lists it under `standards.repos.<repo>.required_checks`,
   take that entry out and deploy the change. Until step 2 is done, a sync
   keeps the check or refuses the repository.
2. On GitHub, take it out of every rule that requires it: *Settings → Rules →
   Rulesets → temper-default-branch-protection → Require status checks to
   pass*, any other ruleset, and *Settings → Branches*. A repository without
   its own list in `config.yml` gets back what any of them still requires.

The next sync keeps what it finds, so the check stays retired. In the other
order, a sync between the steps adds a listed check again. The check of a
required workflow (`standards.required_workflows`, such as `hostname-scan`)
returns with the next sync while the repository has that workflow, so after
step 2 remove the workflow file too, before that sync. To rename a check, add the new name first, wait until it reports,
then retire the old one.

### Bypass actors a release needs

With standards enabled, a sync does not remove an app or deploy key from a
ruleset's bypass list, nor anyone but the standard's own actors from a tag
ruleset's. It also brings no new kind of rule, and no rule on further branches
or tags, into force that would bind them, and no check that they bypass in
another ruleset.
It refuses the repository and says `this would stop releases`, or that the
bypass actors could not be read. Once no release
needs the actor, take it out on GitHub. Where another ruleset already enforces
the missing rule for the actor and nothing else is in the way, the message
names both, and a person can add that rule to temper's ruleset by hand. temper cannot see a release that works
without a bypass, for example a push to a branch that has no rules yet.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for the full development guide.

## Deployment

- **Docker** — `npm run docker:build` builds the multi-stage Alpine image; push and run via your registry/orchestrator of choice.
- **PM2** — can run temper (`pm2 start npm --name temper -- start`). temper never updates or restarts itself; deploying a commit is a separate step.
- **Netcup VPS** — current production target. Single host, 3.8 GB RAM, no swap; see `verify-netcup-deployment.sh` for the post-install checks.

## License

[MIT](LICENSE)

---

<div align="center">

<sub>Part of <a href="https://github.com/pulseengine">PulseEngine</a> &mdash; a WebAssembly Component Model engine for safety-critical systems, with machine-checked proofs for parts of it</sub>

</div>
