<!-- Title: conventional commit, e.g. feat(requests): add a signing deadline
     Every section is required. The "Metadata" check (scripts/check-pr-metadata.sh, run it before pushing) fails if the linked issue,
     a type label, or the risk section is missing. See CLAUDE.md. -->

Closes #

## What changed

## Why

## Reference
- Area: <!-- e.g. area: frontend, area: canister -->
- Milestone: <!-- e.g. M1 Go live on ICP -->
- Design or mockup: <!-- link to the mockup, docs section or review finding, or "n/a" -->

## Choices I made
<!-- Reversible decisions taken without asking, so the owner can overturn them. "None" if none. -->

## Acceptance criteria met
<!-- Copy the criteria from the linked issue and tick each one. -->
- [ ]

## Risk and security impact
<!-- What could break, data or permission changes, encryption and link secrets, Candid compatibility, cycles cost.
     Write "Low: <why>" if there is none. -->

## Docs and decisions
<!-- Required when this PR touches deploy scripts, workflows, icp.yaml or Candid. -->
- [ ] `README.md` or `docs/` updated, or nothing in them changed
- [ ] Decision record added in `docs/decisions/`, or no decision changed

## How it was tested
- [ ] CI passes (Security checks, Metadata, and ICP tests once they run in CI)
- [ ] Candid changes are backward compatible (or the PR says why not)
- [ ] Checked on desktop and phone, if user-facing
