# Releasing wyze-api

How a release gets to npm, and the order to do things in. The plugin ([homebridge-wyze-smart-home](https://github.com/wyze-smart-home/homebridge-wyze-smart-home)) depends on this package, so **`wyze-api` always goes first**.

## How publishing works

- A release is made on GitHub (a **GitHub Release** on the `2.0.0` branch, from `release/<version>`). Publishing the release starts a workflow:
  - One workflow, `npm-publish.yml`, handles both. **Pre-release ticked** → the npm `beta` tag (or `alpha` / `rc`, named by the version). **Pre-release not ticked** → `latest`.
  - The version in `package.json` must agree with the box: a `-beta.`, `-alpha.` or `-rc.` version needs it ticked, a plain version needs it unticked. The workflow stops if they disagree, and if the version is already on npm.
  - The workflow can also be started by hand (`workflow_dispatch`), for example to retry.
- Publishing a GitHub Release **stages** the package on npm (`npm stage publish`) using npm trusted publishing: the package trusts this repository and `npm-publish.yml` (set once with `npm trust github wyze-api --file npm-publish.yml --repo wyze-smart-home/wyze-api --allow-stage-publish`), so there is no token to store or renew. A maintainer then approves the staged version on npmjs.com (Staged Packages) or with `npm stage approve <id>`, which asks for 2FA; until then nothing is public. Check the version and the target branch before you click Publish. A staged version holds its number: to stage the same version again, reject the old one first (`npm stage reject <id>`).
- Until 2.0 is stable, `latest` stays on 1.x (`1.1.15` at the time of writing), so a plain `npm install wyze-api` does not move anyone to 2.x.

## Before the release

1. `npm test` and `npm run lint` pass. That includes the 1.x compatibility test (`tests/compat-1x.test.js`). If it fails because of a difference you meant, record it as described in [downstream.md](downstream.md).
2. `npm audit --omit=dev` is clean, or you know why not.
3. Bump `version` in `package.json`, and give the new section of `CHANGELOG.md` its version heading.
4. Add release notes under `docs/releases/` if the release needs them: what changed, what was checked on real hardware, what is unfinished. Say which plugin version it pairs with.
5. Run the plugin's tests against this build (`npm run dev-link` in the plugin).

## Releasing

1. Make sure `release/<version>` is level with the commit you mean to ship, and pushed (`git branch -f release/<version> 2.0.0`, then `git push origin release/<version>`). Push `2.0.0` too, so the two match.
2. Make the GitHub Release (`v<version>`, **target `release/<version>`, not `2.0.0`**, pre-release ticked for a beta). The tag then sits on the release branch, so a later commit on `2.0.0` cannot slip into it.
3. Watch the publish workflow run on the Actions tab. It stops by itself if the version is already on npm.
4. Check the tags: `npm view wyze-api dist-tags`. For a beta, `beta` points at the new version and `latest` is unchanged.

Then release the plugin (see its `docs/releasing.md`). Its workflow refuses to publish until a `wyze-api` that satisfies its declared range is on npm.

## Getting the release into the upstream repository

Our working branch is `2.0.0`, the same name as upstream's (it was `2.x` until the review of the merge into upstream's `2.0.0`), so a push to either runs the same CI. The `wyze-smart-home` organization's repository is upstream (its default branch is `main` until `2.0.0` is made the default). To bring a release over:

1. Cut `release/<version>` from `2.0.0`, as above, and open the pull request from that branch to upstream `2.0.0`.
2. Merge it with a **merge commit** (or fast-forward), never a squash or rebase. Those rewrite the commits, so the tags would point at commits that are not in upstream's history and the two repositories' histories would diverge.
3. Bring our `2.0.0` back level: `git fetch upstream`, then `git merge --ff-only upstream/2.0.0` on `2.0.0`.

**Tags.** Pushing a branch or merging a pull request never deletes or moves a tag, and never copies one. Tags travel only when you push or fetch them:
- Our release tags (for example `v2.0.0-beta.3`) are on our fork only. Push one to upstream with `git push upstream <tag>` (after the merge, so its commit is in upstream's history).
- Upstream's tags (for example `v2.0.0-beta.1`, `v2.0.0-beta.2`, and the 1.x ones) are missing from our fork. Bring them over with `git fetch upstream --tags`, then `git push origin --tags` for the ones you want.
- Only deliberate commands delete tags: `git push --mirror`, `git push --delete <tag>`, `git fetch --prune-tags`. Do not use them on the release tags.
- The GitHub Release creates its tag on the branch it targets (`release/<version>`), so do it after the release branch exists.

## After

- Install both from the registry into a scratch Homebridge, start it, and check the log for errors.
- Let a beta soak for a while with no new bugs before cutting a stable 2.0.0.
- Not yet done for any release so far: a stable `latest` release. When it happens, an unticked release is what moves `latest`, and every project pinned to 1.x is the audience for it (see [downstream.md](downstream.md)).

## Making `2.0.0` the default branch (once the pull requests are merged)

Until this is done, upstream's default branch is `main` (the old line). Issue forms, the issue-triggered workflows and the "Report" links all read the default branch, so they do not see our versions yet. Do these in order, in both repositories (`wyze-api` first).

1. **Settings.** Set the default branch to `2.0.0`. In the plugin repository also: Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests" (the verify-device workflow opens pull requests), and check the `NPM_TOKEN` secret exists in both.
2. **Labels (plugin repository).** The issue workflows use these labels; create the ones upstream lacks: `from:wyze-api`, `from:readme`, `verified`, `report:works`, `report:partial`, `kind:camera`, `kind:light`, `kind:other`, `needs-info`, `needs-redaction`, `credentials-exposed`, `already-supported`, `new device`, `not-applicable`.
3. **Links and metadata.** Done in the files (`identd113/...` is now `wyze-smart-home/...` in `package.json`, the README, the issue template links and the wiki). Check nothing was missed: `git grep -n identd113` should list only `LICENSE`, `TODO.md` and links to our own plugin issues. Issues are disabled on this repository: problems go to the plugin repository, and the issue template links say so.
4. **Workflows.** `ci.yml`, `wiki-sync.yml` and the README badge use `2.0.0`. Still to do upstream: point CodeQL, dependency-review and njsscan at `2.0.0` (they are tied to `main`), and turn the wiki on, because the wiki sync fails with "Repository not found" until it is.
5. **Wording.** Done: these docs call `2.0.0` the default branch.
6. **Check it works.** Open the new-device form from a README "report" link and from the camera test page; confirm the form opens with the fields filled. Open a throwaway issue and check the triage and label workflows ran. Run "Sync wiki" once and check the wiki shows the new pages (`wyze-api` only).
