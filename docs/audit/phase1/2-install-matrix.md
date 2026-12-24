# Task 2: npm 12 install, measured 2026-12-24 (Node 26.15.0, npm 12.2.3)

| Case | Command | Result |
|:---|:---|:---|
| A. Repo, clean copy | `npm ci` (repo `allowScripts` approves only `better-sqlite3@12.11.1`) | exit 0; better-sqlite3 loads; CPU embeddings (onnxruntime) work without its script; `npm test` 52/52 |
| B. User, local, no approval | `npm init -y && npm i vidilearn-3.0.1.tgz` | npm blocks all 4 scripts, **including better-sqlite3**: the tarball's `allowScripts` is ignored for the installing project. Before this fix: raw `Could not locate the bindings file` stack. After: one error with the fix, exit 1 |
| B. User, local, README fix | `npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3` | works (`metrics`, `doctor`) |
| C. User, global, plain | `npm i -g vidilearn-3.0.1.tgz` | better-sqlite3 blocked; fails |
| C. User, global, flag | `npm i -g --allow-scripts=better-sqlite3 vidilearn-3.0.1.tgz` | works |
| C2. npx, plain | `npx -y --package=<tgz> vidilearn metrics` | fails (blocked) |
| C2. npx, flag | `npx -y --allow-scripts=better-sqlite3 --package=<tgz> vidilearn metrics` | works |
| CI job simulation | steps of `install-as-user` in `.github/workflows/ci.yml`, run locally | 3/3 steps pass |

Install scripts reviewed (read before deciding):

| Package | Script | What it does | Needed? |
|:---|:---|:---|:---|
| better-sqlite3 12.11.1 | `prebuild-install \|\| node-gyp rebuild --release` | downloads a prebuilt native binding or compiles one | **yes**, approved (pinned) |
| onnxruntime-node 1.30.0 | `node ./script/install` | on linux/x64 downloads the CUDA 12 execution provider from NuGet; the CPU runtime is already in the package | no, denied |
| protobufjs 7.6.6 | `node scripts/postinstall` | prints a warning about the dependent's version scheme | no, denied |
| yt-dlp-exec 1.0.2 | `npx bin-version-check-cli python ">=2"`, `node scripts/postinstall.js` | downloads the **latest** yt-dlp release from the GitHub API (unpinned, no checksum) | no, denied; vidilearn uses yt-dlp from PATH or `VIDILEARN_YTDLP_PATH` |

Not measured yet: Node 22 with its bundled npm 10.9.9 and Node 24 with npm 11.21.3 (neither is installed on this machine; the CI matrix covers both).
