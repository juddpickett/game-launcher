# Watch scripts

These are Gitguy's pull-request watch and latest-test-build scripts. They used to live only on the gitguy computer at `/workspace/gitguy/`. This folder is the copy that gets reviewed. An installed copy should be these files, unchanged, in `/workspace/gitguy/` (same names beside each other, including `snapshot_lib.py`). `work/fmt-tree-shas.py` is the formatter `fetch-pr.sh` runs. In this repo that file is `watch/work/fmt-tree-shas.py`. Installed, it is `/workspace/gitguy/work/fmt-tree-shas.py`. `fetch-pr.sh` looks next to itself first, then in `$ROOT/work`.

They run on that computer, not in GitHub Actions. GitHub Actions runs `npm test`, which includes `watch/tests/test_behaviors.py`. Those tests use temporary directories and fixtures in the repo. They cover an unsafe branch or base name, secrets kept out of a pull request's test run, a stale head that must not change state, a merge whose tree cannot be read, and a failed gate check left off the ship list.

## What stays off this repo

Do not commit credentials, tokens, passwords, `git-askpass.sh`, `state.json`, deploy records, or other runtime state. The scripts still use the same environment variable names (`GITHUB_READ_TOKEN`, and `GIT_ASKPASS` pointing at `git-askpass.sh` on the computer).

`GITGUY_ROOT`, `GITGUY_LOGDIR`, `GITGUY_UPLOADS`, `GITGUY_ARCADE_SRC`, and `GITGUY_GIT_CACHE` override the computer's paths for a scratch test. The routines do not set them, so an installed copy still uses `/workspace/gitguy`, `/workspace/uploads`, and `/workspace/arcade-src`.

## Latest test build

`build-latest.sh` rebuilds the draft at https://latest--game-launchpad-pickett.netlify.app. It does not deploy that alias when a game that belongs on the launcher was skipped, is missing from the built site, or has neither a version nor a commit. The previous latest deploy stays, and the output names the game and the reason.

An open pull request that has no committed `site/` folder, and is a Vite project, is built with `npm run build -- --base=./` and included. If that build fails, the run stops instead of keeping the older main.

When a pull request is merged, `handle-pr-event.py` records its saved files as the source for main if those files hash-check and their git tree equals the merge tree, even when the preview build failed and state never stored `tree_snapshot` or `head_sha`. `build-latest.sh` can also pick up a matching folder already saved under the uploads directory.
