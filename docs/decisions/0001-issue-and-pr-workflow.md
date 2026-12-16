# 0001. Issues, PRs and the project board work like Self-Business-OS

- Status: Accepted
- Approved: 2026-12-16 by the owner, who asked in the project thread for a board set up like Self-Business-OS and then for PRs to work the same way, for issue #22

## Decision

- **Board:** [project 19](https://github.com/users/thongton11314/projects/19), copied from Self-Business-OS (project 15). Statuses Backlog, Needs owner, Ready, In Progress, Review, Pushback, Blocked, Done. Fields Priority, Effort, Start date, Target date. Views Board, Needs me, Release plan, Roadmap, Bugs. Its built-in workflows add every new issue and PR from this repo and move them; the `Project board` Actions workflow adds the moves built-in workflows can't make (labels, linked issues), once the owner saves the `GH_PROJECT_KEY` secret.
- **Every task is an issue** from a template (Task, Bug, Chore, Owner decision), titled `[Area] Verb object`, with one `type:` label, an `area:` label (epics and owner decisions skip it) and a milestone. The `Issue triage` check labels incomplete issues `needs-triage`.
- **Every change is a PR** for one issue, from the PR template, titled as a conventional commit (`type(scope): summary`), first line `Closes #<issue>`, with the issue's `type:` label and a filled "Risk and security impact" section. The required `Metadata` check (`scripts/check-pr-metadata.sh`) enforces this and asks for a docs change when deploy scripts, workflows, `icp.yaml` or the Candid file change.
- **Review and merge:** Claude reviews each PR and merges it once the required checks pass. Changes to `.github/`, `scripts/`, `icp.yaml` and `SECURITY.md` request the owner's review through CODEOWNERS and wait for it. Squash merge only, branches deleted after merge.
- **Mainnet:** only the owner deploys to ICP mainnet. Anything that spends cycles or money, changes security posture or scope goes in a `needs-owner` issue assigned to the owner.

## Why

The owner already runs Self-Business-OS this way and knows where to look: Needs me for decisions, Review for PRs, the PR template for what changed and why.

## Rejected alternatives

- Self-Business-OS's "full CI only after the `ready` label" ([its 0025](https://github.com/thongton11314/Self-Business-OS/blob/main/docs/decisions/0025-full-ci-once-per-pr.md)): that rule saves Actions minutes on a large Rust suite. This repo is public, so Actions minutes are free, and its checks are short. Every push runs every check; the `ready` label is kept for later.
- STATUS files and migration-number rules: this repo has no status file and no database migrations yet.

## Consequences

- The merge method and branch protection are repository settings the owner applies (squash only, delete branches on merge, protect `main` with the required checks).
- The `Project board` workflow skips with a notice until `GH_PROJECT_KEY` is saved.
- Files: `CLAUDE.md`, `.github/pull_request_template.md`, `.github/ISSUE_TEMPLATE/`, `.github/CODEOWNERS`, `.github/labeler.yml`, `.github/release.yml`, `.github/dependabot.yml`, `.github/workflows/metadata.yml`, `.github/workflows/labeler.yml`, `.github/workflows/project-board.yml`, `scripts/check-pr-metadata.sh`.
