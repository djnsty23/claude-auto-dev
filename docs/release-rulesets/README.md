# Release protection

A version is a cache key: an install of `v8.193.0` must always get the same tree.
GitHub enforces that with three repository rulesets, defined in this folder.

| Ruleset | Refs | Rules | Bypass |
|---|---|---|---|
| `main.json` (release-main) | the default branch | pull_request (0 approvals), non_fast_forward, deletion | none |
| `stable.json` (release-stable) | `refs/heads/stable` | pull_request (0 approvals), non_fast_forward, deletion | any repository deploy key |
| `tags.json` (release-tags) | `refs/tags/v*` | update, non_fast_forward, deletion (no creation rule) | none |

`node tooling/release-protection.js` reads them back for the acting account and
prints `direct_write=DENIED tag_replace=DENIED tag_delete=DENIED authorized_publish=PASS`
when they hold. `tooling/githooks/pre-push` runs `tooling/push-guard.js`, which
refuses the same force-pushes and tag rewrites locally before they leave.

## Why stable has a bypass and main does not

main changes only through a pull request, which `merge-lock.js` already merges
with `gh pr merge --rebase`. stable must equal the release tag's commit, and a
pull request merge rewrites SHAs, so stable cannot move through one. Its one
bypass actor is a deploy key that lives only on the operator's machine and is
used only by `tooling/publish-release.js`. That script refuses unless the tag
commit is on main, stable moves forward, and a full gate proves the tag
commit's tree. The rationale is in [docs/decisions.md](../decisions.md).

## Publishing a release

After `tooling/bump.js` and the changelog, merge the release PR like any other:
a wrapped `gate:fast` receipt, a review, merge-lock. The full gate runs on
GitHub. The merge pushes to main, and that push runs every gate step in
`.github/workflows/ci.yml`. The green run is what the release is published on.

merge-lock also requires a review of the same head: `--review-receipt`, the
JSON that `cheap-review.js` writes (schema 1, this repo, PR and head exactly,
verdict `approve`). `--review-override "<reason>"`, at least 10 characters,
replaces it when review cannot run, and is recorded in the lock meta and the
deploy ledger. A release that touches a sensitive path (the patterns in
`fast-lane.js`) or falls in a risk class also needs `--escalation-receipt`, the JSON the opus
`code-reviewer` agent prints; an override does not waive it.

```bash
{ git rev-parse HEAD; npm run gate:fast; echo "gate-receipt: exit $?"; } > r.log 2>&1
node plugins/autodev-core/scripts/cheap-review.js review --repo djnsty23/claude-auto-dev --pr <N> --head <PR head sha> --repo-dir . --out review.json
node plugins/autodev-core/scripts/merge-lock.js merge --repo djnsty23/claude-auto-dev --pr <N> --head <PR head sha> --gate-receipt r.log --review-receipt review.json
git fetch origin
gh run list --workflow ci.yml --commit <merged sha>        # wait for its push run to be green
node tooling/ci-run-proof.js --run <run id> --commit <merged sha>
git tag -a v8.193.0 -m "v8.193.0" <the merged release commit on origin/main>
node tooling/publish-release.js --version 8.193.0 --ci-run <run id> --dry-run
node tooling/publish-release.js --version 8.193.0 --ci-run <run id>
```

A receipt from a `full-gate-dispatch.yml` run also takes `--gate-run
djnsty23/claude-auto-dev#<run id>` on the merge-lock line.
Without it merge-lock refuses the receipt whenever GitHub shows a dispatch gate for that head.

`--ci-run` reads the run and its jobs from GitHub itself. It refuses unless the run
is this repository's `ci.yml`, was triggered by a push or a dispatch, succeeded,
tested exactly the tag commit's tree, ran all six jobs (three systems, three sweep
parts) and ran every step of `gate:chain`. When GitHub cannot be read it exits 2,
which is never a pass. `ci-run-proof.js` gives the same answer without publishing.

When GitHub cannot run it, the fallback is a full gate here:
`npm run gate -- --here > gate.log 2>&1` on the release PR's candidate, then
`--gate-receipt gate.log --head <PR head sha>` in place of `--ci-run`. The plain log
is the receipt: gate-lock prints `gate-lock: head <full sha>` first and again just
before its verdict. `--head` is the commit the receipt names. The rebase merge gives
the main commit a new SHA with the same tree, and the script checks the trees match.
Without `--head` the receipt must name the tag commit itself.

The script pushes the tag and stable in one atomic SSH push with the deploy key,
then reads both back over HTTPS.

It ends by running `activate-release.js`, which updates the plugins on this
machine and makes the clock run the new release. Exit 3 means published but not
active here. `--no-activate` skips the step.

## One-time setup of the deploy key

The private key stays in the operator's `~/.ssh`, readable only by that
account. It is never printed, committed or passed on a command line.

```powershell
ssh-keygen -t ed25519 -N '""' -C "claude-auto-dev publish" -f "$env:USERPROFILE\.ssh\claude-auto-dev-publish"
icacls "$env:USERPROFILE\.ssh\claude-auto-dev-publish" /inheritance:r /grant:r "${env:USERNAME}:F"
gh api repos/djnsty23/claude-auto-dev/keys -f title="publish-release (stable bypass)" -f key="$(Get-Content "$env:USERPROFILE\.ssh\claude-auto-dev-publish.pub")" -F read_only=false
```

## Creating the rulesets

```bash
for f in main stable tags; do gh api -X POST repos/djnsty23/claude-auto-dev/rulesets --input docs/release-rulesets/$f.json --jq '.id,.name'; done
node tooling/release-protection.js
```

## Rolling back

Each command is independent. Read the ids first:

```bash
gh api repos/djnsty23/claude-auto-dev/rulesets --jq '.[] | "\(.id) \(.name)"'
gh api -X DELETE repos/djnsty23/claude-auto-dev/rulesets/<id>
gh api repos/djnsty23/claude-auto-dev/keys --jq '.[] | "\(.id) \(.title)"'
gh api -X DELETE repos/djnsty23/claude-auto-dev/keys/<key id>
```

Deleting a ruleset reopens what it guarded at once. Deleting the deploy key
stops `publish-release.js` until a new key is registered. With no rulesets left,
CLAUDE.md's force-push sentence is still true through the pre-push hook, so
`check:claude-md` stays green.
