# Self-hosting Calends

[← README](../README.en.md) | [简体中文](self-hosting.zh-CN.md)

Start with the [Cloudflare or Docker quick start](../README.en.md#quick-start). This guide covers configuration and deployment options beyond the first launch.

Open Calends at `/` and sign in at `/login`. After signing in, `/` redirects to your configured start page, defaulting to `/overview`. Public sharing is optional: enable it in Settings to make the read-only page available at `/public`. See [routes and login redirects](../ARCHITECTURE.md#web-requests-and-state) for details. Add a passkey after setup in **Settings → Security**.

## Cloudflare from source

```bash
git clone https://github.com/imetn/calends
cd calends
npm ci
npx wrangler login
node scripts/wrangler.mjs secret put SETUP_TOKEN
npm run deploy
```

Use a long random string for `SETUP_TOKEN`. The deploy command builds the app, provisions D1 on first deployment and applies migrations. Open `https://<your-worker>.workers.dev/`, enter the token on the login page and set your password.

## Using prebuilt images

Pull and run the image without a source checkout or local build:

```bash
docker pull xizozhe/calends:latest
docker run -d --name calends --restart unless-stopped -p 8787:8787 -v calends-data:/data xizozhe/calends:latest
docker logs calends
```

Open `http://localhost:8787/` and use the setup token printed in the logs on the login page. The named volume `calends-data` persists all of `/data`, including the SQLite database state and generated setup token. No Cloudflare account is required.

For production, pin a full version tag such as `xizozhe/calends:1.109.0` and change it deliberately when upgrading. `latest` tracks the latest stable release; `main` follows the main branch; `1.109` follows releases in that minor series. These moving tags are convenient for updates but do not pin a specific release. You can replace `xizozhe/calends` with `ghcr.io/imetn/calends` in these commands.

If you use the [Compose file from the quick start](../README.en.md#docker) or `docker run`, you can update directly under **Settings → General** (with an optional **Automatic updates** toggle, off by default) without mounting `docker.sock` or installing Watchtower: Calends verifies the signed release manifest and checksum, unpacks the release under `/data/updater` on your persistent volume (so recreating the container keeps the updated version), backs up your SQLite ledger, and rolls back automatically if health checks fail. Pulling a newer Docker image later (`docker compose pull && docker compose up -d`) automatically takes precedence and cleans up older overlays. Set `CALENDS_IN_APP_UPDATE=0` if you prefer strictly immutable containers managed externally.

To upgrade an installation using `latest`, pull the new image, then recreate the container with the same volume:

```bash
docker pull xizozhe/calends:latest
docker stop calends
docker rm calends
docker run -d --name calends --restart unless-stopped -p 8787:8787 -v calends-data:/data xizozhe/calends:latest
docker logs calends
```

Removing the container preserves the named volume. Reuse the same volume and any environment variables, restart policy or other options from your original installation. For a pinned version, use the desired version tag in both `docker pull` and `docker run`.

### Image registries

Since v1.1.0, prebuilt images are published to both registries and can be pulled anonymously, without `docker login`:

- Docker Hub: `xizozhe/calends` (equivalently `docker.io/xizozhe/calends`).
- GitHub Container Registry (GHCR): `ghcr.io/imetn/calends`.

Both provide multi-architecture images for `linux/amd64` and `linux/arm64`. [The image workflow](../.github/workflows/docker.yml) publishes `main` for main-branch builds and version tags (`1.109.0`, `1.109`, and `latest`) for stable `v1.109.0` releases.

Building from source does not depend on a published Calends image; it still downloads base images and build dependencies.

## Docker from source

The repository includes a [Dockerfile](../docker/Dockerfile) and [Compose configuration](../docker/docker-compose.yml). From a source checkout:

```bash
cd docker
docker compose up -d --build
docker compose logs calends
```

Compose builds `calends:local`, starts the service on port 8787 and mounts the named volume `calends_calends-data` at `/data`. Open `http://localhost:8787/` and use the setup token from the logs on the login page. To update after obtaining newer source, run `docker compose up -d --build` in `docker/` again. `docker compose down` preserves the volume; `docker compose down -v` deletes the ledger volume.

The supplied `docker/docker-compose.yml` builds from source. To use a prebuilt image instead, use [`docker/compose.prebuilt.yml`](../docker/compose.prebuilt.yml).

Use `ghcr.io/imetn/calends:latest` as an alternative, or pin a version such as `1.109.0`. In `docker/`, run `docker compose -f compose.prebuilt.yml pull` followed by `docker compose -f compose.prebuilt.yml up -d` to start or upgrade this configuration. Compose recreates the container when the image changes and retains `calends_calends-data`.

To build and run without Compose, from the repository root:

```bash
docker build -f docker/Dockerfile -t calends:local .
docker run -d --name calends --restart unless-stopped -p 8787:8787 \
  -v calends-data:/data calends:local
docker logs calends
```

Choose one method for an installation: Compose uses the volume `calends_calends-data`, while the `docker run` example uses `calends-data`.

The image runs the same Worker in a single Node process with SQLite. It applies migrations at startup and runs scheduled work every 15 minutes, matching the Cloudflare cron. No Cloudflare account is required.

A typical ledger uses about 100–150 MB of memory with near-zero idle CPU. These are test-environment observations, not a guarantee for every workload; sustained operation on a 1 CPU, 1 GB VPS has not been verified. Compose defaults to a 512 MB container memory limit. The JavaScript heap is capped at 192 MB; backups up to 20 MB can be restored. To change the heap cap, set `NODE_OPTIONS` and keep `--disable-warning=ExperimentalWarning`. Building the image needs far more memory than running it, so use the prebuilt image on small servers. Upgrades keep the data in place, and you can return to an earlier version by running its tag on the same volume, as long as the schema has not moved past that version.

Request bodies are limited to 64 KB for login routes, 20 MB for backups, imports and assistant chat, 11 MB for file uploads, 15 MB for MCP, and 4 MB otherwise. A declared oversized request returns 413. The former `INTERNAL_PORT` setting is no longer used; `PORT` is the only listening port.

The container refuses to start, and keeps restarting with an explanation in `docker logs`, if the database is missing while other databases or the `setup-token` file are still in `/data`. This usually means the volume or `DATA_DIR` changed. Fix the mount; to start over on purpose, delete `setup-token` as well.

Persist all of `/data`, which includes the database state and generated setup token. The frontend is built without personal files from `local/`.

## Without Docker (systemd)

On Debian or Ubuntu, one command installs Calends with its own copy of Node and starts it on `127.0.0.1:8787`. Point your own reverse proxy at that port:

```bash
curl -fsSL https://calends.date/install.sh | sudo bash
```

Run the same command to upgrade, or click **Update** directly under **Settings → General** (which also includes an opt-in **Automatic updates** toggle, off by default). Both paths verify the signed release manifest and checksum, stop the service, back up your SQLite ledger, and automatically restore the previous version and ledger if the new release fails health checks. `--version 1.109.0` installs a specific version, and `--uninstall` removes the program and updater units while keeping your data and settings. To read the script first, download it and run it with `sudo bash install.sh`.

The rest of this section is the same installation done by hand, for other distributions.

A small VPS doesn't need Docker. Since 1.26.0, each [release](https://github.com/imetn/calends/releases) includes a tarball that runs the same code as the image, needs no npm install, and works on x86 and ARM. It requires Linux, systemd and a system-wide Node 24 (check with `node -v`); the service can't read a Node installed under a home directory, such as with nvm.

```bash
VERSION=1.109.0
curl -fLO https://github.com/imetn/calends/releases/download/v$VERSION/calends-$VERSION.tar.gz
curl -fLO https://github.com/imetn/calends/releases/download/v$VERSION/calends-$VERSION.tar.gz.sha256
sha256sum -c calends-$VERSION.tar.gz.sha256
sudo mkdir -p /opt/calends
sudo tar -xzf calends-$VERSION.tar.gz -C /opt/calends --strip-components=1 --no-same-owner
sudo cp /opt/calends/calends.service /etc/systemd/system/
sudo systemctl daemon-reload
```

If you're moving from Docker, copy the data now (replace `calends` with your container name) and put the container's environment variables in `/etc/calends.env`, described below. Don't copy over a service that has already started, and don't move a subpath deployment this way. Skip this step on a fresh install:

```bash
sudo docker stop calends
sudo mkdir -p -m 700 /var/lib/private
sudo docker cp calends:/data/. /var/lib/private/calends/
```

Then start the service:

```bash
sudo systemctl enable --now calends
sudo journalctl -u calends -n 20
```

Don't send the setup token and password over the public internet in plain text. Forward the port first with `ssh -L 8787:localhost:8787 user@your-server`, open `http://localhost:8787/` and set your password with the setup token from the log. Data lives in `/var/lib/calends`, memory is capped at 512 MB, and the service restarts if the process exits unexpectedly.

Put settings from [Configuration](#configuration) in `/etc/calends.env`, one `NAME=value` per line and protected with `sudo chmod 600`, then run `sudo systemctl restart calends`. Behind a reverse proxy, set `HOST=127.0.0.1`. Leave `DATA_DIR` unchanged and keep `PORT` above 1024. The tarball is built for the root path; use Docker to deploy under a subpath.

To upgrade or roll back, replace the code and leave the data alone. You can only roll back to a version whose database schema is no older than your data, so export a backup in Settings first. Set `VERSION` to the version you want, download and verify its tarball, then run:

```bash
sudo systemctl stop calends
sudo rm -rf /opt/calends
sudo mkdir -p /opt/calends
sudo tar -xzf calends-$VERSION.tar.gz -C /opt/calends --strip-components=1 --no-same-owner
sudo cp /opt/calends/calends.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start calends
```

## Upgrading

When a newer release is out, Settings marks the version row; open it for an excerpt of the release notes, a short note on how your installation type upgrades with a link to this section, and the upgrade command for one-line installs. Export a backup in Settings before upgrading.

- **Deploy to Cloudflare button / GitHub fork (recommended default for Cloudflare)**: the button copied this repository into your Git account and connected Workers Builds, which deploys every push with zero Cloudflare API tokens required. Open **Actions → Sync upstream → Run workflow** in your GitHub copy to fast-forward your default branch to upstream `main`, `latest` (newest stable release tag), or a specific tag such as `v1.109.0`. To automate this every 6 hours, first make sure GitHub Actions is enabled on your fork's **Actions** tab, then add a repository Actions variable `CALENDS_AUTO_SYNC=true` under **Settings → Secrets and variables → Actions → Variables** (defaults to `latest`; override with `CALENDS_AUTO_SYNC_REF` if needed; note that GitHub automatically pauses scheduled workflows on public repositories after 60 days without activity). If upstream changed `.github/workflows/`, either sync once locally or set an `UPSTREAM_SYNC_TOKEN` secret to a fine-grained PAT with Contents and Workflows write access (or a classic PAT with `workflow` scope). If your copy has local commits, update from a local clone with `git pull https://github.com/imetn/calends main` and `git push`; if Git refuses to merge unrelated histories, clone `imetn/calends` and deploy from source instead.
- **Cloudflare in-app updates (optional / CLI deploys)**: for `wrangler deploy` users without Workers Builds, or anyone wanting one-click updates, 6-hour automatic updates, and one-click rollback directly inside **Settings → General → Cloudflare updates**. Provide your Account ID, Worker name, and a Cloudflare API token with `Workers Scripts: Edit`. Note that Cloudflare's `Workers Scripts: Edit` permission applies at the account level (scoped to an account, not a single Worker): to avoid storing the token in D1, set it as the `CF_UPDATE_API_TOKEN` Worker secret via `node scripts/wrangler.mjs secret put CF_UPDATE_API_TOKEN` (or encrypted in Cloudflare Dashboard), then leave the token field blank in Settings; alternatively use a dedicated account or revoke the token after manual updates. **Choose either in-app updates or Git / Workers Builds auto-deploy, not both**: pushing to a connected fork or running Sync upstream will redeploy from Git and can overwrite an in-app update.
- **Cloudflare from source**: `git pull && npm ci && npm run deploy`. The deploy applies new migrations.
- **Docker (Compose / `docker run` / NAS panels)**: click **Update** under **Settings → General** (with optional automatic updates every 6 hours, no `docker.sock` required), or upgrade the image externally with `docker compose pull && docker compose up -d`. For `docker run` image upgrades, recreate the container as described in [Using prebuilt images](#using-prebuilt-images); for subpath (`BASE_PATH`) or custom source builds, `git pull` and run `docker compose up -d --build`.
- **One-line install**: update directly from **Settings → General** (with optional automatic updates every 6 hours), or run `curl -fsSL https://calends.date/install.sh | sudo bash` again. Existing installs created before in-app updates were added enable the feature after running the install script once.
- **Tarball without the installer**: follow the steps at the end of [Without Docker (systemd)](#without-docker-systemd).

## Configuration

For Cloudflare, set variables and bindings in your Wrangler configuration and use secrets for credentials. For Docker, pass supported environment variables with `-e` or through Compose.

| Setting                                                        | Cloudflare                  | Docker                                             | Purpose                                                                                                                                                                              |
| -------------------------------------------------------------- | --------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SETUP_TOKEN`                                                  | Secret                      | Environment variable; generated if unset           | Used to set the owner password on a fresh install.                                                                                                                                   |
| `SITE_URL`                                                     | Variable                    | Environment variable                               | Public URL used in reminders and calendar links; auto-detected if unset.                                                                                                             |
| `TRUST_PROXY`                                                  | —                           | Environment variable                               | Usually leave unset. `off` ignores `X-Forwarded-For`; a comma-separated IP or CIDR list adds proxies to trust, such as another CDN. See [Custom domains](#custom-domains-and-https). |
| `EMAIL`, `MAIL_FROM`, `MAIL_FROM_NAME`                         | Email binding and variables | `MAIL_FROM` / `MAIL_FROM_NAME` with `SMTP_*` below | Optional email delivery; see [Email reminders](#email-reminders). Other notification channels are configured in the app.                                                             |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASS` | —                           | Environment variables                              | Native SMTP email delivery for Docker and `install.sh` installs; see [Email reminders](#email-reminders).                                                                            |
| `OLD_HOSTS`                                                    | Variable                    | Not forwarded by the image entrypoint              | Comma-separated old domains. With `SITE_URL` set, pages on these hosts redirect there with HTTP 301; API, MCP and calendar feeds remain accessible.                                  |
| `BASE_PATH`                                                    | Variable                    | Build argument and environment variable            | Optional subpath without a trailing slash, e.g. `/calends`. Use the same value at build time and runtime; see [subpath deployment](#subpath-deployment).                             |
| `CALENDS_APP_PROMO`                                            | Variable                    | Environment variable                               | On by default. `false`, `0` or `off` hides the App invitation, including the folded entry. Device management, pairing and sync still work.                                           |
| `CALENDS_TELEMETRY`, `DO_NOT_TRACK`                            | Variable                    | Environment variable                               | `CALENDS_TELEMETRY=0` or `DO_NOT_TRACK=1` turns off anonymous usage statistics and hides the group in Settings; see [Privacy](../README.en.md#privacy).                              |
| `FILES`                                                        | R2 bucket binding           | Built in, stored under `DATA_DIR/files`            | Storage for the Files page. Without the binding on Cloudflare, uploads are turned off.                                                                                               |
| `FILES_LIMIT_MB`                                               | Variable                    | Environment variable                               | Total file storage limit in MB; default `300`. Each file is at most 10 MB.                                                                                                           |
| `CALENDS_IN_APP_UPDATE`                                        | —                           | Environment variable                               | Default enabled in Docker (`1`). Set `0` to turn off in-app one-click and automatic updates when managing upgrades externally (e.g. Watchtower).                                     |
| `CF_UPDATE_API_TOKEN`                                          | Secret                      | —                                                  | Optional Worker secret holding the Cloudflare `Workers Scripts: Edit` token (preferred over D1 storage; never written to D1).                                                        |
| `DATA_DIR`                                                     | —                           | Environment variable                               | SQLite data directory; default `/data`. Persist this directory in a volume.                                                                                                          |
| `PORT`                                                         | —                           | Environment variable                               | Listening port; default `8787`.                                                                                                                                                      |
| `HOST`                                                         | —                           | Environment variable                               | Listening address; default `0.0.0.0`. Without Docker, set `127.0.0.1` behind a reverse proxy. With Docker, leave it and publish with `-p 127.0.0.1:8787:8787`.                       |

For file uploads on Cloudflare, create a private R2 bucket with `npx wrangler r2 bucket create calends-files`, add `"r2_buckets": [{ "binding": "FILES", "bucket_name": "calends-files" }]` to your Wrangler configuration, then redeploy. Keep public access disabled. Without `FILES`, uploads are unavailable and the rest of the ledger continues to work. Docker stores content under `/data/files`; persist the entire `/data` volume.

### Personal Cloudflare configuration

By default, deployment-specific settings live in the git-ignored `local/` directory:

- `local/wrangler.jsonc`: your domain, database ID, sender address and other Wrangler settings. The npm scripts select this file automatically when it exists.
- `local/public/`: your own icons and other static assets. Files here override matching files in `app/public/` at build time.

When managing secrets for a deployment that uses `local/wrangler.jsonc`, use the same wrapper as the npm scripts:

```bash
node scripts/wrangler.mjs secret put SETUP_TOKEN
```

Set `CALENDS_LOCAL` to keep these files outside the repository. It accepts an absolute path or a path relative to the repository root; an unset or empty value still uses `local/`. Both Wrangler configuration and the `public/` asset overrides use this directory, including during local development.

For example, with the repository checked out as `calends`:

```text
workspace/
├── calends/              # Git checkout
└── my-deploy/            # Personal files outside Git
    ├── wrangler.jsonc
    └── public/
        └── icons/
            └── logo.svg
```

Copy the repository's `wrangler.jsonc` into `my-deploy/`, then adjust its paths. Wrangler resolves relative paths from the configuration file's directory, so update these fields while preserving the other settings and bindings:

```jsonc
{
  "$schema": "../calends/node_modules/wrangler/config-schema.json",
  "main": "../calends/worker/index.ts",
  "assets": { "directory": "../calends/dist", "binding": "ASSETS", "not_found_handling": "single-page-application", "run_worker_first": true },
  "d1_databases": [{ "binding": "DB", "database_name": "calends", "migrations_dir": "../calends/worker/migrations" }],
}
```

Run commands from the repository root, using the same directory for deployment and secrets:

```bash
CALENDS_LOCAL=../my-deploy npm run deploy
CALENDS_LOCAL=../my-deploy node scripts/wrangler.mjs secret put SETUP_TOKEN
```

An explicit `--config`/`-c` takes precedence over automatic configuration selection. If the personal `wrangler.jsonc` does not exist, the wrapper leaves Wrangler's default configuration selection intact. Local Worker and migration commands keep data in `<repo>/.wrangler/state` regardless of the configuration directory; an explicit `--persist-to` still takes precedence.

### Custom domains and HTTPS

For Cloudflare, add your domain to the active Wrangler configuration before deploying:

```jsonc
"routes": [{ "pattern": "calends.example.com", "custom_domain": true }],
"vars": { "SITE_URL": "https://calends.example.com" }
```

Merge `SITE_URL` into any existing `vars` object. For Docker, put the service behind Caddy, Nginx or Traefik with HTTPS and set `SITE_URL` to the external URL. Passkeys require a secure context, so use HTTPS for public access.

Calends finds the visitor IP for login rate limiting on its own: `X-Forwarded-For` counts only when the connection comes from a local or private address or from Cloudflare, and the visitor is the first untrusted address reading from the right. Caddy, Traefik and Cloudflare Tunnel work as they are. Nginx must add the header, or anyone can choose the IP used for rate limiting:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

The app's live updates use a long-lived event stream; for Nginx settings, see [Live updates](sync-api.md#live-updates).

Publish the port only to the proxy (`-p 127.0.0.1:8787:8787`). If Calends is reachable without a proxy, set `TRUST_PROXY=off`: visitors on the same private network can set this header, and so can anyone on the internet when Docker shows connections as coming from its gateway, as Docker Desktop, rootless Docker and some IPv6 port mappings do. Behind a CDN other than Cloudflare, add its address ranges, such as `TRUST_PROXY=192.0.2.0/24,198.51.100.7`; without them all visitors share the CDN's address.

### Email reminders

Cloudflare deployments can send email through the `EMAIL` binding. The repository's `wrangler.jsonc` contains commented examples for `send_email`, `MAIL_FROM` and `MAIL_FROM_NAME`; enable these with a verified sender. Then configure the **Email** channel in the app.

Docker and `install.sh` deployments support native SMTP directly through environment variables (pass them in `docker-compose.yml` / container settings or `/etc/calends.env`, then add an **Email** channel with your recipient address in **Settings → Notification channels**):

| Variable                 | Required                                | Default / Rules                                                                                                                                            |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SMTP_HOST`              | Yes (enables SMTP)                      | Bare hostname or IP address (no `smtp://`, path, or `:port`).                                                                                              |
| `SMTP_TLS`               | No                                      | `starttls`, `implicit`, or `plain`. Defaults to `implicit` when `SMTP_PORT=465`, otherwise `starttls` (STARTTLS upgrade is required and never downgrades). |
| `SMTP_PORT`              | No                                      | `587` (`starttls`), `465` (`implicit`), or `25` (`plain`).                                                                                                 |
| `SMTP_USER`, `SMTP_PASS` | Optional pair                           | Set both or omit both (use an app password for Gmail / Fastmail / QQ / 163). Disallowed when `SMTP_TLS=plain`.                                             |
| `MAIL_FROM`              | Required unless `SMTP_USER` is an email | Single ASCII sender address; automatically reuses `SMTP_USER` when omitted and `SMTP_USER` is an email address.                                            |
| `MAIL_FROM_NAME`         | No                                      | Sender display name; defaults to `Calends`.                                                                                                                |

Notes for native SMTP:

- Calends automatically embeds its logo and bundled subscription/payment icons as `cid:` inline attachments over SMTP, so private NAS or LAN installs show rich HTML reminder emails without exposing Calends publicly.
- For private/self-signed SMTP certificates, mount the CA certificate and set Node's `NODE_EXTRA_CA_CERTS`.
- Microsoft 365 / Outlook.com accounts that have disabled SMTP basic authentication are not supported by username/password SMTP; use another provider or a custom relay.
- Invalid SMTP environment variables disable mail and log a sanitized diagnostic without blocking ledger startup; check the Email channel sheet in Settings and click **Test** after restarting.
- Protect files containing `SMTP_PASS` (`docker-compose.yml`, `/etc/calends.env` with `chmod 600`) and host access: Calends clears `SMTP_PASS` from Node's `process.env` after startup, but container definitions and the OS initial process environment (`/proc/<pid>/environ`) still hold startup variables.

If you prefer routing email through an external relay or automation service, **Custom webhook** remains available: the JSON payload includes `html`, `inlineHtml` (`cid:` references), `attachments` (`{ cid, filename, contentType, encoding, content }`), `text`, `markdown`, `subject`, `intro`, `kind`, `sections`, and `url`.

Telegram, Lark/Feishu, DingTalk, WeCom, Slack, Discord, Bark, ntfy, ServerChan and custom webhooks need no additional server configuration.

## Deploy with an AI agent

Copy this prompt into Claude Code, Codex, Cursor or another coding agent with terminal access:

```text
Deploy Calends (https://github.com/imetn/calends), a self-hosted subscription ledger, for me.
Read README.en.md and docs/self-hosting.md first.
1. Ask whether I want Cloudflare Workers or Docker, and whether I have a custom domain.
2. Cloudflare: clone the repo, run npm ci, verify Wrangler login, generate a random SETUP_TOKEN,
   set it with node scripts/wrangler.mjs secret put SETUP_TOKEN, then run npm run deploy.
   Configure my custom domain in the active Wrangler configuration before deploying, if requested.
3. Docker: prefer a prebuilt image from xizozhe/calends (or ghcr.io/imetn/calends).
   Pin a version such as 1.109.0 for production, pull it, then run it on port 8787 with
   calends-data mounted at /data. Read the setup token with docker logs calends.
   Build from source only when needed, for example for subpath deployment.
   For public access, configure HTTPS with my chosen proxy.
4. Verify the app URL at / reaches the login page at /login. Give me the app URL and setup token,
   then explain how to add a passkey and connect an assistant from the AI access page at /connect.
```

## Subpath deployment

To serve Calends under a path such as `https://example.com/calends/`, build and run with the same `BASE_PATH`, and make the reverse proxy keep the prefix when forwarding:

```bash
docker build -f docker/Dockerfile --build-arg BASE_PATH=/calends -t calends:local .
docker run -d --name calends -p 127.0.0.1:8787:8787 -v calends-data:/data \
  -e BASE_PATH=/calends -e SITE_URL=https://example.com/calends calends:local
```

Open `https://example.com/calends/`; after login, it redirects to the configured start page (default `/calends/overview`). Login is at `/calends/login`, AI access at `/calends/connect` and the optional read-only public page at `/calends/public`. MCP clients use `/calends/mcp`. For Cloudflare, set `BASE_PATH` in the environment when running `npm run deploy` and in the Worker's `vars`. See [routes and login redirects](../ARCHITECTURE.md#web-requests-and-state) for access rules.
