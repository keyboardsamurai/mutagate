# Releasing

A release starts when the maintainer pushes a `vX.Y.Z` tag, with a suffix for a candidate (`v1.0.0-rc.1`). `.github/workflows/release.yml` tests the tag, builds the package with `test/package.mjs`, publishes `skill-vX.Y.Z`, installs from that tag, and creates the GitHub Release with `mutagate-vX.Y.Z.tgz`, `SHA256SUMS`, a build provenance attestation and the matching `CHANGELOG.md` section as notes. Each name keeps the full version, including its suffix.

`0.x` versions and versions with a suffix are marked prerelease on GitHub. Every release force-pushes the package to the orphan `skill` branch ([ADR-0014](adr/0014-skill-branch-distribution.md)). A release candidate moves `skill`, so a plain install gets the candidate. A user who wants the last stable version installs from its `skill-v<version>` tag, with `npx skills add keyboardsamurai/mutagate#skill-v<version> -a <harness> --copy`. Replace `<version>` with that stable version. Release tags from `v1.0.0-rc.1` on must be signed with SSH; earlier tags were not signed.

Never commit to the `skill` branch or create `skill-v*` tags by hand.

## Routine release

The release goes through a pull request from the release branch (`fix/X.Y.Z`) to `main`. The bump commit is on the release branch; the tag is on the merge commit.

From 1.0 on, release candidates included, `npm test` fails when a ✅ pair of the README matrix has a record in `test/evidence/live/` from another minor line than `VERSION`, or from another harness version than its pin in `test/harness-versions.json`. So a minor release needs a full sweep after the regeneration (step 2), which puts the new `VERSION` into the hook runtime, and before the test (step 4): `npm run eval -- --lang java,kotlin,python,typescript,go,csharp --repeat 2`. A new harness pin needs a sweep of that harness (`--harness <name>`). A patch release keeps the records. The first sweep is on `1.0.0-rc.1`, after all other 1.0 work. The records keep the package digest for audit; the test does not check it, because each README or runner fix would then cost a full sweep.

```sh
OLD=0.9.5 V=1.0.0-rc.1                            # OLD = previous version
# 0. Once before the first signed tag: choose an existing SSH public key.
#    Replace the path below with that key and add it as a signing key on GitHub.
git config gpg.format ssh
git config user.signingkey ~/.ssh/id_ed25519.pub
# 1. On the release branch: bump the version.
npm pkg set version=$V
sed -i.bak -E "s/^export const VERSION = '[^']+';/export const VERSION = '$V';/" scripts/mutagate.mjs && rm scripts/mutagate.mjs.bak
# The SessionStart golden payloads carry the version too.
sed -i.bak -E "s/mutagate [0-9][^ ]* active/mutagate $V active/" test/payloads/*/SessionStart.expected.json && rm test/payloads/*/SessionStart.expected.json.bak
# README: "mutagate X active"; docs/install.md: "mutagate X" and "skill-vX".
sed -i.bak -E "s/(mutagate |skill-v)$OLD/\1$V/g" README.md docs/install.md && rm README.md.bak docs/install.md.bak
# README: "0.9.x is a beta" names the minor line. A new 0.x minor line changes it; 1.0.0-rc.1 removes the sentence.
git grep -n -F "$OLD" -- ':!CHANGELOG.md' ':!docs/adr' ':!test/evidence'   # remaining hits must be history
# 2. Regenerate the generated files.
npm run generate:runtime
npm run generate:hooks
# 3. CHANGELOG.md: add "## [$V] - <YYYY-MM-DD>" below "## [Unreleased]", so the Unreleased entries move under it.
#    Links: "[Unreleased]: …/compare/v$V...HEAD" and a new "[$V]: …/compare/v$OLD...v$V".
# 4. Test. Add `npm run test:integration` when runners changed.
npm test
npm run test:installer
npm run test:performance
d="$(mktemp -d)/pkg" && node test/package.mjs "$d" && MUTAGATE_INSTALL_SOURCE="$d" npm run test:installer   # prints bytes, fails at >= 380 KB; then the install check of the publish job
# 5. Commit, push, open the pull request.
git commit -am "mutagate $V"
git push origin HEAD
gh pr create --base main --title "mutagate $V"
# 5b. The hook latency budget is tight on ubuntu-latest (#55): run the performance job on the branch, and merge only when it passes.
gh workflow run nightly.yml --ref "fix/$V"
```

At merge:

```sh
# 6. Set the release date in the "## [$V]" heading, then merge with a merge commit.
git commit -am "changelog: $V release date" && git push origin HEAD
gh pr merge <number> --merge
# 7. Sign the merge commit tag. release.yml moves skill and makes skill-v$V for every release.
git switch main && git pull --ff-only
git tag -s v$V -m v$V
git push origin v$V
```

Then verify:

```sh
gh run watch "$(gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')"
git ls-remote origin refs/heads/skill refs/tags/skill-v$V
gh release view v$V
t=$(mktemp -d) && gh release download v$V --repo keyboardsamurai/mutagate -D "$t" \
  && (cd "$t" && shasum -a 256 -c SHA256SUMS) && gh attestation verify "$t/mutagate-v$V.tgz" --repo keyboardsamurai/mutagate
d=$(mktemp -d) && cd "$d" && git init -q && DISABLE_TELEMETRY=1 npx --yes skills@1.5.26 add keyboardsamurai/mutagate#skill-v$V -a claude-code --copy -y \
  && .claude/skills/mutagate/scripts/mutagate --version          # prints: mutagate $V
```

If `verify` fails, nothing is published: fix on `main` and release the next patch version. Do not reuse the tag: the "release tags" ruleset blocks deletion of `v*` tags. If `publish` fails after a skill ref was pushed, re-run the failed job; the skill commit is reproducible. If the job fails again at the same step, the cause is in the tagged code: fix on `main` and release the next patch version. `skill-vX.Y.Z` then has no GitHub Release and no attestation; say so in `CHANGELOG.md` (0.9.4 is such a version).

## First public release (one-time)

Do these steps once, in order, for 0.9.0. Each command is for the maintainer; none of it runs in CI.

### 1. Pre-flight on the private repo

Every release-prep change is committed, `npm test` passes, and these print nothing:

```sh
git ls-files | grep -E '^\.(claude|mcp|ignore|DS_Store)'
git grep -n -e '/Users/[t]ag'
grep -oE '(src|href)="docs/[^"]+"' README.md | cut -d'"' -f2 | xargs git ls-files --error-unmatch >/dev/null
```

`.claude/plans/` is untracked; it is not in the public history.

### 2. Mirror backup, then squash to one commit

```sh
git clone --mirror . ../mutagate-private-history.git
gh api users/keyboardsamurai --jq .id                      # 67417
git config user.name 'Antonio Agudo'
git config user.email '67417+keyboardsamurai@users.noreply.github.com'
git checkout --orphan public
git add -A
git commit -m 'mutagate 0.9.0'
git branch -M public main
git reflog expire --expire=now --all && git gc --prune=now
```

Accept when all of these hold:

```sh
git count-objects -vH                         # size-pack under 15 MB
git log -p | grep -c '/Users/[t]ag'           # 0
git log --format='%an <%ae>' | sort -u        # only the noreply address
git rev-list --count HEAD                     # 1
```

Keep `../mutagate-private-history.git` offline; never push it.

### 3. Secret scan

```sh
gitleaks detect --source . --redact --report-path ../mutagate-0.9.0-gitleaks.json
```

Accept when it reports `no leaks found`. Keep the report as release evidence (not in the repo).

### 4. Create the repo and push `main`

```sh
gh repo create keyboardsamurai/mutagate --public --source . --remote origin \
  --description 'Mutation testing as a hook: blocks coding agents until their tests catch the bugs'
git push -u origin main
```

Wait for `ci` on `main` to pass before tagging.

### 5. Repo settings

```sh
R=keyboardsamurai/mutagate
gh repo edit $R --enable-discussions --enable-wiki=false \
  --add-topic mutation-testing,agent-skills,claude-code,codex,pitest,stryker,mutmut,quality-gate
gh api -X PUT repos/$R/private-vulnerability-reporting
for l in false-block runner-request; do gh label create $l --repo $R; done
```

Rulesets: no protection on `main`. `v*` tags are created by hand but never moved or deleted. The `skill` branch and `skill-v*` tags have no ruleset: on a personal-account repo GitHub refuses the GitHub Actions app as a bypass actor, and only the owner has write access. `release.yml` is the only writer by convention.

```sh
gh api -X POST repos/$R/rulesets --input - <<'EOF'
{"name":"release tags","target":"tag","enforcement":"active",
 "conditions":{"ref_name":{"include":["refs/tags/v*"],"exclude":[]}},
 "rules":[{"type":"update"},{"type":"deletion"}],"bypass_actors":[]}
EOF
gh api repos/$R/rulesets --jq '.[].name'
```

By hand in Settings → General → Social preview: upload a 1280×640 PNG (made from `docs/img/mutagate_banner.png`).

### 6. Reserve the npm name

Publish a 0.0.0 placeholder from a temp dir. Never publish from the repo, and never remove `"private": true` from the dev `package.json`.

```sh
npm view mutagate                          # expect E404 before the first publish
d=$(mktemp -d) && cd "$d"
cat > package.json <<'EOF'
{"name":"mutagate","version":"0.0.0","description":"Name reserved. Install the skill: npx skills add keyboardsamurai/mutagate#skill","license":"MIT","repository":"github:keyboardsamurai/mutagate"}
EOF
printf '# mutagate\n\nName reserved. See https://github.com/keyboardsamurai/mutagate\n' > README.md
npm publish --access public
cd - && rm -rf "$d"
```

### 7. Move the red-test ticket into an issue

```sh
gh issue create --repo keyboardsamurai/mutagate --title 'One red test file errors every import-linked python target' \
  --body-file docs/red_test_cascade_ticket.md --label bug
gh issue close <number> --reason completed --comment 'Fixed in 0.9.0 (candidates 1-3).'
git rm docs/red_test_cascade_ticket.md
# Replace the path in test/review-fixes.md with the issue URL, then:
git grep -n red_test_cascade                # prints nothing
git commit -am 'Move the red-test cascade ticket to an issue' && git push
```

### 8. Tag and verify v0.9.0

```sh
git tag v0.9.0 -m v0.9.0
git push origin v0.9.0
```

Then run the checks in "Routine release" with `V=0.9.0`. Also confirm the `skill` branch holds only `SKILL.md`, `README.md`, `LICENSE`, `scripts/` and `references/`:

```sh
git fetch origin skill && git ls-tree --name-only origin/skill
```

Stranger smoke test: on a clean VM, follow the README Quick start verbatim for Claude Code and Codex. Reach the first block in 5 min or less (C# 10 min or less).

### 9. Soft launch

No Show HN for 0.9.0; it waits for 1.0.

- Day 0: pull requests to [VoltAgent/awesome-agent-skills](https://github.com/VoltAgent/awesome-agent-skills) and [ithiria894/awesome-claude-code-hooks](https://github.com/ithiria894/awesome-claude-code-hooks). skills.sh lists the repo from install telemetry; check <https://skills.sh> after the first installs.
- Day 1: pull request to [theofidry/awesome-mutation-testing](https://github.com/theofidry/awesome-mutation-testing). Courtesy notes to the PIT, Stryker, mutmut and gomutants maintainers.
- Day 14 or later: the [hesreallyhim/awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code) web form.
- Open a pinned Discussion for weekly metrics (stars, skills.sh installs, issue mix). mutagate has no telemetry of its own.

## 1.0 gate

The nightly `performance` artifact keeps ordered hook samples and a separate disk profile. CI puts only the gated hook cache root on `/dev/shm`; the scratch repositories and Git stay on disk. Fixture Outbox and payload preparation precede the timer. The disk profile gives state-write count, p50, p99, max and count above 80 ms, with the CPU model and filesystems. Replacing the state file can stall on some disks: up to 396 ms on one CI runner class, with 33 of 12,800 writes over 80 ms and none on the other classes. A user whose cache is on such a disk pays this cost. The artifact reports it; the job does not gate it. [#135](https://github.com/keyboardsamurai/mutagate/issues/135) tracks its reduction.

The job requires the exact count of successful state and Result replaces per synchronous hook in the repository's literal table. This counts successful renames onto session state (including the Outbox) and Results. It does not count direct writes without a rename, renames outside `state/` and `results/`, lock-file operations, failed rename attempts or detached handlers. An extra or missing replace fails, including a write hook that fails open with zero replaces. The job writes the gated figures before the disk pass; if that pass fails, the artifact keeps those figures and the failure reason, and the job fails. Paired startup controls remain available with `MUTAGATE_PERF_CONTROLS=1`, off by default. See [performance measurements](performance.md).

Criterion 7 of PRD §12 applies to the `v1.0.0` tag. Use the seven most recent scheduled runs of `nightly.yml` on `main` before the proposed tag commit's date, including failed and unfinished jobs. Do not select only green nights or substitute dispatches. A gap, a rerun, multiple runs on one UTC night, an unfinished night, or a latest night older than the day before the tag commit is a note to weigh. The script prints each note on one line at the top and again in the summary.

For each fixed hook budget, the script reports the median of exactly seven nightly p95 values. Each nightly job still checks plain p95 and stays red on a bad night. A red night or a missing or failed replace guard is a note in the release report, not a blocker by rule. JVM Runner cold, warm and report times are single measurements, not p95 samples; the script reports their seven-night medians with the existing limits. It reads budgets from repository code shared with the nightly job, validates every required path and finite figure, and names the night and path on invalid evidence. Figures must come from the memory-cache pass with the fixed budget table. It reads neither `legacy` nor the on-disk pass; the count guard is a separate top-level field. Keep the old drain figure in `legacy` for at least seven scheduled nights after the timer correction lands.

Scheduled nights before 2026-12-08 measured hooks with the cache on disk. The script rejects those artifacts with `hook cache must use memory`. The first possible set of seven valid nights runs from 2026-12-08 through 2026-12-14. The tag commit must be dated after the last selected run.

The script uses the Git date of the proposed tag commit, fetches the selected runs and artifacts through `gh`, and prints each night, median and note. It exits nonzero when fewer than seven distinct runs exist, a required artifact or figure cannot be read or is invalid, or a median exceeds its budget. An unfinished night still needs all required figures. It prints the temporary evidence directory for inspection. With the proposed tag commit checked out, run this command.

```sh
node test/release-performance.mjs HEAD
```

For the release candidate, the maintainer records the reading in [#60](https://github.com/keyboardsamurai/mutagate/issues/60) as information. Before tagging `v1.0.0`, the script must exit 0. The maintainer weighs its notes and records the release decision in the same issue.

The criteria are in [docs/prd.md §12](prd.md#12-acceptance-criteria-release-gate-for-v10), and only there. The open work is the GitHub milestone `1.0`; the release steps are in [#60](https://github.com/keyboardsamurai/mutagate/issues/60). 1.0 goes out in two steps:

1. `1.0.0-rc.1` when criteria 1 to 6 and 8 to 12 hold. It is a prerelease, announced on the soft-launch channels above.
2. `1.0.0` when criterion 7 and the soak criteria 13 to 15 also hold (30 days, installs, false-block share). A fix during the soak gives `rc.2`. The 30 days start again only when the fix is for a P0 issue.

The Show HN goes out with `1.0.0`. If the installs are under 50 at 30 days after `rc.1`, it goes out on the release candidate instead, and the count is checked again 30 days later.

The Claude Code plugin is not on the 1.0 path.
