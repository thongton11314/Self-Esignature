# Working rules for Claude sessions

Self e-Signature is a browser e-signature app with optional on-chain records on the Internet Computer (Rust canister in `backend/`, PDF seal in `seal/`, app in `src/`). Chat history and Claude memory are not kept between sessions, so **this repo is the memory**. Anything decided or learned that a later session needs goes into the repo, in the same PR.

## Read first, every session

1. `docs/decisions/README.md` and the records it lists: what the owner approved. Don't contradict them; propose a new record instead.
2. `docs/architecture.md`, `docs/icp.md` and `docs/spaces.md` before changing the canister, encryption, links or deploys.
3. The [project board](https://github.com/users/thongton11314/projects/19): what's next (Ready), waiting on the owner (Needs me), and in review.

## Gates you must respect

- **Mainnet:** only the owner deploys to ICP mainnet and funds canisters. Never run `npm run deploy:ic` against mainnet or tag a release unless asked.
- **Owner decisions:** anything that changes scope, security posture, spending (cycles, paid services) or mainnet goes in an issue labeled `needs-owner` and assigned to `thongton11314`, from the Owner decision template. Don't decide it yourself.

## Naming

| Thing | Convention | Example |
|---|---|---|
| Issue | `[Area] Verb object`; Area is Frontend, Canister, Seal, Infra or Platform | `[Frontend] Add a date field` |
| Owner decision issue | `[Decision] Topic` | `[Decision] Pick the permanent app address` |
| PR title (becomes the squash commit) | Conventional commit: `type(scope): summary`, types `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `build`, `perf`, `security` | `feat(requests): add a signing deadline` |
| Branch | `type/<issue>-<slug>`, unless the session's environment assigns a branch name | `feat/31-signing-deadline` |

The `Metadata` check enforces the PR title format.

## Filing an issue (every task is an issue first)

Use the issue templates, or `gh api repos/thongton11314/self-esignature/issues` with:

| Field | Rule |
|---|---|
| Title | `[Area] Verb object` (see Naming) |
| `type:` label | Exactly one: `feature`, `bug`, `chore`, `docs`, `security`, `spike` |
| `area:` label | At least one: `frontend`, `canister`, `seal`, `infra` (not needed for `epic` issues). `needs-owner` decision issues skip these field rules |
| Milestone | `M1 Go live on ICP`, `M2 Mainnet checks` or `Release 2 Hardening` |
| Parent | If it belongs to an epic (Go live #7, Mainnet checks #13), add it as a sub-issue: `POST .../issues/{epic}/sub_issues` with `sub_issue_id` |
| Body | The Task form's sections: goal, scope, Given/When/Then criteria, design reference, data and permissions, edge cases, security, dependencies, test plan, open questions |

The "Issue triage" check labels incomplete issues `needs-triage` and comments with what's missing.

## Opening a PR

- One issue per PR. Branch from `main`. The PR template's sections are all required.
- **Before pushing, run the Metadata check yourself** with the title, body and labels you will use: `scripts/check-pr-metadata.sh --title "feat(requests): ..." --body-file /tmp/pr.md --labels "type: feature"`. After opening, `scripts/check-pr-metadata.sh --pr <n>` gives CI's answer for the live PR.
- **Add the `type:` label in the very next call after creating the PR.** The create-PR API can't set labels; the check waits up to 60 s for it, then fails.
- Near the top of the body: `Closes #<issue>` (or `Refs #<issue>` when it doesn't finish the issue). Area labels are added automatically from changed files.
- Fill **Risk and security impact**: data or permission changes, encryption and link secrets, Candid compatibility, cycles cost; "Low: <why>" if none.
- A PR that changes `icp.yaml`, `scripts/`, `.github/workflows/` or `backend/signatures.did` also changes `docs/` or `README.md`, or carries the `no-docs-needed` label with the reason in the PR.
- List reversible choices you made under "Choices I made" so the owner can overturn them.
- Changes under `.github/`, `scripts/`, `icp.yaml` and `SECURITY.md` request the owner's review (CODEOWNERS); wait for it.
- Squash merge only. Claude reviews and merges to `main` once the required checks pass ([0001](docs/decisions/0001-issue-and-pr-workflow.md)).

## Definition of done

- Every acceptance criterion met and ticked in the PR.
- Tests added for new behavior; Security checks, Metadata and the ICP tests green.
- Candid changes backward compatible, or the break is explained and approved.
- No secrets, signing links (the part after `#`), access codes or personal data in code, logs or fixtures.
- Docs and decision records updated if anything changed.

## Keeping the board current

The board updates itself from GitHub events: new issue or PR → Backlog, PR linked → Review, changes requested → Pushback, merged or closed → Done, reopened → Ready. With the `GH_PROJECT_KEY` secret, the `Project board` workflow also moves `needs-owner` issues to Needs owner, `blocked` issues to Blocked, and the issues a PR closes along with it. Your job is to keep the repo data right:

- Blocked by something outside the project: add the `blocked` label and a comment saying what and who.
- Need the owner: open or relabel as `needs-owner`, assign `thongton11314`, and say exactly what to decide.
- Scope changed: update the issue's acceptance criteria before the PR, not after.
- Found extra work: file a new issue with full metadata; don't widen the current PR.
