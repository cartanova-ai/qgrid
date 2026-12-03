# Release image

The release workflow packs and verifies the CLI, builds the image from that
verified tarball and smoke-tests it, publishes the packages to npm, and then
pushes `ghcr.io/cartanova-ai/qgrid:<CLI version>`. Images currently
target Linux amd64, matching dev0. There is no mutable `latest` deployment tag.

Build locally:

```sh
curl --fail --location https://registry.npmjs.org/@cartanova/qgrid-cli/-/qgrid-cli-2.10.3.tgz --output deploy/docker/qgrid-cli.tgz
docker build --platform linux/amd64 --build-arg QGRID_VERSION=2.10.3 -t qgrid:2.10.3 deploy/docker
```

CI reuses the local release tarball that passed the CLI smoke check and verifies
its installed version. It does not download the just-published package again:
npm metadata and tarball propagation can lag behind a successful publish.
CI builds and tests once, copies the existing API/web output into the CLI bundle,
then packs both release packages without repeating lifecycle hooks. npm receives
those exact tarballs. Ordinary manual CLI packing retains its prepack checks.
The tarball is ignored by Git.

GitHub Actions caches the image layers. OS packages and the pinned Claude CLI
are installed before the changing qgrid tarball and version label, so a release
can reuse them. To measure a warm build of an existing version, run the workflow
manually with `benchmark_image=true`; it builds and smoke-tests without replacing
an existing published image tag.

Node, Claude Code, and Antigravity CLI (`agy`) versions are pinned in the
Dockerfile. The server starts the packaged API directly, without running any
CLI's update path. To bump `agy`, copy `version`, the build id from `url`, and
`sha512` from the official manifest
`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json`. It runs as
UID 1000 under tini. Set `QGRID_DB_HOST`, `QGRID_DB_PORT`, `QGRID_DB_USER`,
`QGRID_DB_PASSWORD`, and `QGRID_DB_NAME` for the database. `HOST`, `PORT`, and
`NODE_ENV` default to `0.0.0.0`, `44900`, and `production`.

Alternatively, mount a JSON object at `/run/secrets/qgrid-env`. Its values take
precedence over environment variables. Never bake runtime secrets into an image.
Persist `/tmp/qgrid-anthropic-config` and `/tmp/qgrid-anthropic` if Claude session
files must survive container replacement.

## Antigravity

The antigravity provider runs the bundled `agy`. Each antigravity account keeps
its Google login in its own HOME under `QGRID_ANTIGRAVITY_HOME_DIR`
(`/home/node/.qgrid/antigravity` in this image), as a plain file because the
container has no system keychain. Mount a persistent volume there, or every
container replacement signs all accounts out. A named volume inherits the
image directory's `node` ownership; a bind mount must be owned by UID 1000.

To add an account, press **Add Antigravity account** in the dashboard, then
**Google 로그인 열기**. The server starts `agy acp --login` for the account's
HOME and the dashboard opens the Google sign-in in a new tab. After signing in,
paste the authorization code, or the full URL of the `antigravity.google` page
you land on, and press **연결**. Finish within 10 minutes. A card whose account
needs to sign in again shows the same flow.

The terminal login still works. The dashboard shows the command under
**서버 터미널에서 로그인**:

```sh
docker exec -it <container> env HOME=/home/node/.qgrid/antigravity/<slot> agy acp --login
```

Open the printed URL, sign in, and paste the code back; there is no time
limit. It prints which Google account signed in and exits. Then press
**로그인 확인**. Removing the account in the dashboard also deletes its login
directory. Accounts are routed like other providers, by
weight among those under their quota threshold.

Each signed-in account runs one resident `agy acp` process under its HOME, and
every request opens a short-lived ACP session in it, so requests skip the CLI
start-up cost. Reconnecting or removing an account stops its process; the next
request starts a fresh one.
