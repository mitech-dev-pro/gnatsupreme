# GNAT Supreme Care — VPS Deployment

End-to-end guide for deploying the full stack (Express/Prisma/PostgreSQL backend, React/Vite frontend, Redis, BullMQ) to a single Ubuntu/Debian VPS behind Nginx. No Docker.

This is the full-stack version of `backend/DEPLOYMENT.md` (backend-only). Where the two overlap, this document and that one should stay consistent — `backend/DEPLOYMENT.md` still documents the single-process systemd path; this document leads with PM2, which is what actually gets you cluster concurrency and the separate BullMQ worker process.

## 0. Topology

- One VPS, one Nginx instance, **one hostname** (`fapem.milifeghana.com` in the examples below — swap in your own):
  - `/` serves the built frontend (static files)
  - `/api/` reverse-proxies to the Node backend on `127.0.0.1:4000`, which already mounts every route under `/api/*` (see `backend/src/app.ts`) — same-origin, so no CORS is needed and cookies work without any `SameSite=none` complication.
- PostgreSQL and Redis run on the same host, bound to `127.0.0.1` only (not exposed publicly).
- PM2 runs two apps as the `gnatsupreme` user (see `backend/ecosystem.config.cjs`):
  - `gnatsupreme-backend` — the HTTP API, cluster mode (one process per CPU core by default)
  - `gnatsupreme-worker` — a BullMQ worker (fork mode, one process) that consumes the `report20` and `member-import` queues off Redis, so large Excel/CSV parsing never blocks the API's event loop. Concurrency *within* that one process is controlled by `WORKER_CONCURRENCY`, not by adding more PM2 instances — see the comment in `ecosystem.config.cjs`.
- Redis is required — the app won't start without a valid `REDIS_URL` (`backend/src/config/env.ts`).

Adjust the hostname, paths, and the `gnatsupreme` service account name to match your environment. (An earlier version of this doc assumed two separate hostnames, `portal.example.com`/`api.example.com` — if you deliberately want that split instead, put the API on its own `server_name` block rather than the `/api/` location in section 6, and set `CORS_ORIGIN`/`VITE_API_URL` to the API's own origin.)

## 1. Base server setup

### 1a. Create a sudo user and disable root SSH login

If you're currently logging in as `root`, create a non-root sudo user first:

```bash
adduser deploy
usermod -aG sudo deploy
```

Copy your SSH key over and confirm you can log in as `deploy` **before** disabling root login — don't skip the verification step, or you can lock yourself out.

Copy your key to `deploy` (run from your local machine):

```bash
ssh-copy-id deploy@your-vps-ip
```

If `ssh-copy-id` isn't available, do it manually while still logged in as root on the VPS:

```bash
mkdir -p /home/deploy/.ssh
cp ~/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh
chmod 600 /home/deploy/.ssh/authorized_keys
```

In a **new** terminal (keep your root session open), confirm login and sudo both work:

```bash
ssh deploy@your-vps-ip
sudo whoami   # should print "root"
```

Only once that's confirmed, edit `/etc/ssh/sshd_config`:

```bash
sudo nano /etc/ssh/sshd_config
```

Set:

```
PermitRootLogin no
PasswordAuthentication no
```

(`PasswordAuthentication no` disables password-based SSH login entirely, not just for root — worth setting if you're only using SSH keys, since it kills brute-force attempts against any account.)

Restart SSH:

```bash
sudo systemctl restart ssh
```

Verify in yet another new terminal: `ssh root@your-vps-ip` should now be refused, while `ssh deploy@your-vps-ip` still works. Keep the original root session open until this check passes, in case you need to revert.

From here on, run every `sudo` command in this guide as `deploy`, not `root`.

### 1b. Install packages

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git nginx build-essential

# Node.js (use the major version declared in backend/package.json / .nvmrc if present)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# PM2 (process manager, global install — runs both the API cluster and the BullMQ worker)
sudo npm install -g pm2

# Dedicated, unprivileged service account
sudo useradd --system --create-home --shell /usr/sbin/nologin gnatsupreme
```

## 2. PostgreSQL

```bash
sudo apt install -y postgresql postgresql-contrib
sudo -u postgres psql <<'SQL'
CREATE USER gnatsupreme WITH PASSWORD 'replace-with-strong-password';
CREATE DATABASE gnatsupreme OWNER gnatsupreme;
SQL
```

Confirm PostgreSQL only listens on localhost (`listen_addresses = 'localhost'` in `postgresql.conf`, the default) — the backend connects over `127.0.0.1`, never over the public interface.

Set up automated backups (pg_dump on a cron/systemd timer, shipped off-host) before going live — see section 7.

## 3. Redis

```bash
sudo apt install -y redis-server
```

Harden `/etc/redis/redis.conf`:

```conf
bind 127.0.0.1 -::1
protected-mode yes
requirepass replace-with-a-strong-redis-password
supervised systemd
```

```bash
sudo systemctl enable --now redis-server
sudo systemctl restart redis-server
redis-cli -a 'replace-with-a-strong-redis-password' ping   # expect PONG
```

Do not expose port 6379 outside localhost — leave it off any firewall allow-list. The backend requires `REDIS_URL` to start (it backs the BullMQ `report20`/`member-import` job queues — see `backend/src/queues/import.queue.ts` and `backend/src/worker.ts`); set it in `/etc/gnatsupreme/backend.env`, matching the same password:

```
REDIS_URL="redis://:replace-with-a-strong-redis-password@127.0.0.1:6379"
```

## 4. Backend

```bash
sudo install -d -o gnatsupreme -g gnatsupreme /opt/gnatsupreme/src
sudo install -d -o gnatsupreme -g gnatsupreme /opt/gnatsupreme/backend
sudo install -d -o gnatsupreme -g gnatsupreme /var/lib/gnatsupreme/uploads
sudo install -d -o gnatsupreme -g gnatsupreme /var/log/gnatsupreme
sudo install -d -o root -g gnatsupreme -m 750 /etc/gnatsupreme
```

(`install -d` only applies `-o`/`-g` to the directories named explicitly — not to `/opt/gnatsupreme` itself if it had to be created along the way, which would be `root`-owned since these run via `sudo`. That's fine: `gnatsupreme` only needs write access inside these four leaf directories, not to `/opt/gnatsupreme` itself.)

Clone the monorepo once to a working checkout, owned by `gnatsupreme` — `sudo -u gnatsupreme <command>` runs the command directly rather than through the account's login shell, so the `nologin` shell set in section 1 doesn't block it:

```bash
sudo -u gnatsupreme git clone <your-repo-url> /opt/gnatsupreme/src
```

For a redeploy, `cd /opt/gnatsupreme/src && sudo -u gnatsupreme git pull` instead of cloning again.

The checkout contains the whole monorepo (`backend/` and `frontend/` side by side), but `/opt/gnatsupreme/backend` — the path PM2's `cwd` points at in `ecosystem.config.cjs` — needs to contain the backend app directly, not nested under a `backend/` subfolder. Sync it across, then build at the deploy path. `--exclude .env` matters here: that's where the env symlink set up below lives, and a plain `rsync --delete` without it would wipe that symlink on every sync since the source checkout has no `.env` file:

```bash
sudo -u gnatsupreme rsync -a --delete --exclude node_modules --exclude dist --exclude .env /opt/gnatsupreme/src/backend/ /opt/gnatsupreme/backend/
cd /opt/gnatsupreme/backend
sudo -u gnatsupreme npm ci
sudo -u gnatsupreme npm run build
```

Copy `backend/.env.production.example` to `/etc/gnatsupreme/backend.env`, fill in every placeholder (`DATABASE_URL`, `JWT_ACCESS_SECRET`, `FRONTEND_ORIGIN=https://fapem.milifeghana.com`, `REDIS_URL`, etc.), then lock it down. Run this as `root` (plain `sudo`, not `sudo -u gnatsupreme`) — `/etc/gnatsupreme` is `750` owned by `root:gnatsupreme`, so `gnatsupreme` can read inside it but not create files there:

```bash
sudo cp /opt/gnatsupreme/backend/.env.production.example /etc/gnatsupreme/backend.env
sudo chown root:gnatsupreme /etc/gnatsupreme/backend.env
sudo chmod 640 /etc/gnatsupreme/backend.env
sudo nano /etc/gnatsupreme/backend.env
```

`npm run migrate:deploy` (and every other script) reads env vars via `prisma.config.ts`'s / `env.ts`'s `dotenv/config`, which loads a `.env` from the current directory — never `/etc/gnatsupreme/backend.env` directly. Two different consumers need that file, in two different ways:

- **Manual one-off commands** (section 4a) source it into the shell by hand each time.
- **The PM2-managed API and worker processes** need it every time they start or restart, so symlink it into place once — `dotenv/config` then picks it up automatically on every `node dist/server.js` / `node dist/worker.js`, exactly like local dev's `backend/.env` already works:

```bash
sudo -u gnatsupreme ln -s /etc/gnatsupreme/backend.env /opt/gnatsupreme/backend/.env
```

(`gnatsupreme` has group-read on `/etc/gnatsupreme/backend.env` — `640 root:gnatsupreme` — so it can read through the symlink even though it can't write there directly.)

Run migrations, then start both PM2 apps:

```bash
cd /opt/gnatsupreme/backend
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run migrate:deploy'

sudo -u gnatsupreme pm2 start ecosystem.config.cjs --env production
sudo -u gnatsupreme pm2 list
sudo -u gnatsupreme pm2 logs --lines 50
```

The current PM2 configuration chooses approximately half the available CPUs, with a minimum of one and a maximum of four API workers. Each API worker has its own five-connection PostgreSQL pool, leaving headroom for PostgreSQL, Redis, and the import worker on the shared VPS.

Persist the process list across reboots:

```bash
sudo -u gnatsupreme pm2 save
pm2 startup systemd -u gnatsupreme --hp /home/gnatsupreme
# run the sudo command it prints
```

Log rotation for PM2's own log files (separate from the app's structured JSON logging to `LOG_FILE`):

```bash
sudo -u gnatsupreme pm2 install pm2-logrotate
```

Useful commands going forward: `pm2 list`, `pm2 logs gnatsupreme-backend`, `pm2 logs gnatsupreme-worker`, `pm2 restart gnatsupreme-backend gnatsupreme-worker`, `pm2 monit` — all run as `sudo -u gnatsupreme <command>` unless you're SSHed in directly as that account.

(The systemd unit in `deploy/gnatsupreme-backend.service` still exists as a single-process fallback — see `backend/DEPLOYMENT.md` — but don't run it alongside PM2 for the same app; pick one.)

### 4a. Running one-off backend npm commands

Any `npm run <script>` you invoke by hand (`admin:create`, `admin:reset-password`, `db:seed-geography`, `migrate:deploy`, etc.) needs the same env-sourcing wrapper as the migration step in section 4 — `dotenv/config` only loads a `.env` from the current directory, and `/etc/gnatsupreme/backend.env` is otherwise only read automatically by systemd's `EnvironmentFile=`. Running the script without it fails with `Invalid environment configuration` (`DATABASE_URL`/`JWT_ACCESS_SECRET`/`FRONTEND_ORIGIN` reported as `undefined`).

General pattern — run as `gnatsupreme`, from `/opt/gnatsupreme/backend`:

```bash
cd /opt/gnatsupreme/backend
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run <script>'
```

For example, creating the first admin user:

```bash
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run admin:create'
```

Resetting an admin's password:

```bash
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run admin:reset-password'
```

Seeding geography data (regions/districts), if not already loaded:

```bash
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run db:seed-geography'
```

`create-admin.ts` and `reset-admin-password.ts` prompt interactively (`@inquirer/prompts`) — that works fine over a normal SSH session, just not piped/non-interactive.

## 5. Frontend

The app reads `VITE_API_URL` (see `frontend/src/lib/api.ts`) — just the origin, no `/api` suffix (the code appends `/api` itself). Vite bakes this in at build time, so it needs to exist *before* `npm run build` runs. Rather than passing it inline on the command every deploy, persist it as `.env.production` in the checkout — Vite auto-loads that file for `vite build` (mode defaults to `production`):

```bash
cd /opt/gnatsupreme/src/frontend
echo 'VITE_API_URL=https://fapem.milifeghana.com' > .env.production
npm ci
npm run build
```

`.env.production` is gitignored (see root `.gitignore`), so this survives `git pull` untouched but never gets committed — set it once per environment, not on every deploy.

If the build fails with `Cannot find module '../lightningcss.linux-x64-gnu.node'` (or a similar native-binary error from `esbuild`/`rolldown`): `package-lock.json` was generated on a non-Linux machine, and `npm ci` sometimes fails to resolve the correct platform-specific optional dependency binary — a known npm bug, not a code issue. Fix by re-resolving instead of trusting the lockfile as-is:

```bash
rm -rf node_modules
npm install
```

(`node_modules` isn't committed, so this is safe.) Then retry the build.

Ship the output (`frontend/dist/`) to a static path the Nginx site serves from, owned by an unprivileged account:

```bash
sudo install -d -o gnatsupreme -g gnatsupreme /var/www/gnatsupreme-portal
sudo rsync -a --delete frontend/dist/ /var/www/gnatsupreme-portal/
```

## 6. Nginx and TLS

Single site, single `server_name` — static frontend at `/`, API reverse-proxied at `/api/`. This supersedes `backend/deploy/nginx.conf` (which assumes the separate-hostname layout) — don't install that file as-is here.

`/etc/nginx/sites-available/fapem.milifeghana.com`:

```nginx
upstream gnatsupreme_api {
    server 127.0.0.1:4000;
    keepalive 16;
}

server {
    listen 80;
    listen [::]:80;
    # gnatsupreme.com serves the exact same app as a second hostname -- same server block, same
    # cert (see the certbot -d flags below), same FRONTEND_ORIGIN_ALIASES entry in the backend env
    # (see backend/.env.production.example) so credentialed API requests from this hostname aren't
    # rejected by CORS.
    server_name fapem.milifeghana.com gnatsupreme.com;

    client_max_body_size 10m;

    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_comp_level 5;
    gzip_types application/json application/javascript text/css text/plain text/xml image/svg+xml;

    root /var/www/gnatsupreme-portal;
    index index.html;

    # API — every backend route is already mounted under /api/* (see backend/src/app.ts), so the
    # full incoming path must be forwarded unchanged. NOTE: no trailing slash after the port on
    # proxy_pass — a trailing slash tells Nginx to strip the matched /api/ prefix before forwarding,
    # which would 404 every request unless the client double-prefixed it (e.g. /api/api/members).
    location /api/ {
        proxy_pass http://gnatsupreme_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 10s;
        proxy_read_timeout 60s;
    }

    # Frontend — static SPA with client-side routing fallback
    location ~* \.(?:js|css|svg|png|jpg|jpeg|gif|webp|woff2?)$ {
        try_files $uri =404;
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    location = /index.html {
        expires -1;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/fapem.milifeghana.com /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

Obtain a TLS certificate for the hostname via Let's Encrypt (or your organization's approved process):

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d fapem.milifeghana.com -d gnatsupreme.com
```

Certbot rewrites the Nginx config to add the 443 server block and (normally) a redirect from the port-80 block. **Verify the redirect actually landed** — `sudo nginx -T | grep -A3 "listen 80"` should show a `return 301 https://$host$request_uri;` (or equivalent) in the port-80 server block; if it doesn't (certbot occasionally leaves the HTTP block unredirected depending on the installed version/flags), add it yourself:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name fapem.milifeghana.com gnatsupreme.com;
    return 301 https://$host$request_uri;
}
```

Also confirm the renewal timer is active (`systemctl status certbot.timer`).

Set `FRONTEND_ORIGIN` in the backend env file to the exact HTTPS origin (`https://fapem.milifeghana.com`) — the app uses credentialed cookies, so this cannot be `*`. Since gnatsupreme.com serves the same app, also set `FRONTEND_ORIGIN_ALIASES=https://gnatsupreme.com` — without it, any credentialed non-GET request made while the page is loaded from gnatsupreme.com (not fapem.milifeghana.com) gets rejected by CORS.

### 6a. Security headers

`helmet()` in `backend/src/app.ts` already covers every `/api/*` response, but the static frontend (served directly by Nginx at `/`, never touching Express — see section 0) gets nothing by default. An [HTTP Observatory](https://developer.mozilla.org/en-US/observatory) scan of the bare frontend will fail on exactly this (missing CSP, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy) until these are added at the Nginx layer.

Create `/etc/nginx/snippets/security-headers.conf` (shared so the 443 server block and any other site can `include` the same file):

```nginx
# CSP tailored to this app's actual resources: same-origin scripts/styles/API, Google Fonts,
# no third-party embeds. script-src has no 'unsafe-inline' -- index.html's only inline script
# was moved to frontend/public/theme-init.js for exactly this reason; if you add a genuinely
# inline <script> back to index.html, this will need a nonce or hash, not a blanket relaxation.
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Cross-Origin-Opener-Policy "same-origin" always;
add_header Cross-Origin-Resource-Policy "same-origin" always;
# Cross-Origin-Embedder-Policy is deliberately left out -- require-corp/credentialless would
# block the cross-origin Google Fonts request above unless those requests also carried a
# matching CORP header, which fonts.gstatic.com doesn't send. Scores neutrally either way on
# Observatory, so it's not worth breaking fonts over.
# HSTS: only ever `include` this snippet inside the 443 (TLS) server block -- a plain-HTTP
# response enforcing HSTS makes no sense and some clients ignore/reject it there. This
# deployment's port-80 block is redirect-only (see above) and never includes this file, so the
# header is hardcoded rather than branched on $scheme; `map` isn't usable here anyway since it's
# only valid in the top-level http {} context, not inside a location-level include. Starts short
# per hstspreload.org's own advice -- raise the max-age once you've confirmed nothing on the site
# still needs plain HTTP, and only add "preload" if you're prepared to submit to the HSTS preload
# list (that one is effectively permanent -- removal takes months to propagate even after you
# stop sending the header).
add_header Strict-Transport-Security "max-age=15768000; includeSubDomains" always;
```

Include it in the 443 server block that certbot created. **Nginx's `add_header` inheritance has a sharp edge here**: a location only inherits its parent's `add_header` list when that location has *zero* `add_header` of its own -- and two of this site's locations (the versioned-asset one and `/index.html`) already set their own `Cache-Control`. Add the `include` once at the server level (covers `/api/` and the plain `location /`, which have no `add_header` of their own) *and again inside those two Cache-Control locations specifically*, or the exact responses the Observatory scan actually requests (`/index.html`, and every `.js`/`.css` asset) will silently get none of this:

```nginx
server {
    listen 443 ssl;
    server_name fapem.milifeghana.com gnatsupreme.com;
    # ... certbot's ssl_certificate / ssl_certificate_key / include options-ssl-nginx.conf ...

    include snippets/security-headers.conf;

    client_max_body_size 10m;
    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_comp_level 5;
    gzip_types application/json application/javascript text/css text/plain text/xml image/svg+xml;

    root /var/www/gnatsupreme-portal;
    index index.html;

    location /api/ {
        proxy_pass http://gnatsupreme_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 10s;
        proxy_read_timeout 60s;
    }

    location ~* \.(?:js|css|svg|png|jpg|jpeg|gif|webp|woff2?)$ {
        include snippets/security-headers.conf;
        try_files $uri =404;
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    location = /index.html {
        include snippets/security-headers.conf;
        expires -1;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

Then validate and reload:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

Re-run the Observatory scan afterward to confirm the CSP doesn't break anything in practice (Google Fonts failing to load, or the API becoming unreachable, would show up immediately as a visibly broken page -- check the browser console for CSP violation reports, which name the exact blocked resource and directive).

**Verify**, for each hostname (`fapem.milifeghana.com` and `gnatsupreme.com`):

```bash
curl -sI https://fapem.milifeghana.com/ | grep -iE "strict-transport|x-frame|x-content-type|content-security|referrer-policy"
curl -sI http://fapem.milifeghana.com/   # expect 301, not 200 -- confirms the port-80 redirect
curl -sI https://gnatsupreme.com/ | grep -iE "strict-transport|x-frame|x-content-type|content-security|referrer-policy"
curl -sI http://gnatsupreme.com/

# Submit a scan and poll it (the API is asynchronous -- a single POST does not return the result)
curl -s -X POST "https://observatory-api.mdn.mozilla.net/api/v2/scan?host=fapem.milifeghana.com"
curl -s "https://observatory-api.mdn.mozilla.net/api/v2/analyze?host=fapem.milifeghana.com"
curl -s -X POST "https://observatory-api.mdn.mozilla.net/api/v2/scan?host=gnatsupreme.com"
curl -s "https://observatory-api.mdn.mozilla.net/api/v2/analyze?host=gnatsupreme.com"
```

Also confirm a credentialed API request made while the page is loaded from gnatsupreme.com actually works end to end (log in via gnatsupreme.com and submit any form) -- this exercises `FRONTEND_ORIGIN_ALIASES`, which the headers above don't touch.

## 7. Backups

Back up before every deploy that includes a migration, and on a recurring schedule regardless:

```bash
pg_dump -U gnatsupreme -h 127.0.0.1 gnatsupreme | gzip > gnatsupreme-$(date +%F).sql.gz
```

Also back up `/var/lib/gnatsupreme/uploads` (member documents, marriage certificates, etc.) — it is not reproducible from the database. Ship both off-host on a schedule (cron/systemd timer + remote/object storage); Redis in this deployment holds only ephemeral/queue state and does not need backing up.

## 8. Deploying an update

Both apps ship a `deploy-update` npm script (`backend/scripts/deploy-update.sh`, `frontend/scripts/deploy-update.sh`) that wraps the full pull → build → publish sequence:

```bash
cd /opt/gnatsupreme/src/backend
sudo -u gnatsupreme npm run deploy-update

cd /opt/gnatsupreme/src/frontend
sudo -u gnatsupreme npm run deploy-update
```

The backend script's last step is `pm2 restart gnatsupreme-backend gnatsupreme-worker` — since PM2 itself runs as `gnatsupreme` (section 4), that needs no root/sudoers rule at all; it's just talking to the PM2 daemon it already owns. Everything else in both scripts (`git pull`, `rsync`, `npm ci`/`build`, `prisma migrate deploy`, the health-check `curl`) also runs as `gnatsupreme` against paths it already owns.

Equivalent manual steps, if you'd rather run them by hand or the scripts don't fit your setup:

```bash
# Pull the latest source into the working checkout
cd /opt/gnatsupreme/src
sudo -u gnatsupreme git pull   # or your artifact deploy step

# Backend
sudo -u gnatsupreme rsync -a --delete --exclude node_modules --exclude dist --exclude .env /opt/gnatsupreme/src/backend/ /opt/gnatsupreme/backend/
cd /opt/gnatsupreme/backend
sudo -u gnatsupreme npm ci
sudo -u gnatsupreme npm run build
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run migrate:deploy'
sudo -u gnatsupreme pm2 restart gnatsupreme-backend gnatsupreme-worker
curl --fail https://fapem.milifeghana.com/api/health

# Frontend (.env.production already sits in the checkout from the first deploy — no need to set it again)
cd /opt/gnatsupreme/src/frontend
npm ci
npm run build
sudo rsync -a --delete dist/ /var/www/gnatsupreme-portal/
```

Prisma migrations are forward-only — test schema changes against a restored copy of production data before applying them live, and take the PostgreSQL backup in section 7 first.

## 9. Performance rollout and production checks

Enable PostgreSQL query statistics before capturing the pre-release baseline. `shared_preload_libraries` requires a PostgreSQL restart; do this during a maintenance window and preserve any existing preload libraries in the value:

```bash
sudo -u postgres psql -c "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements';"
sudo systemctl restart postgresql
sudo -u postgres psql -d gnatsupreme -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;"
```

After the index migration, run the verification commands with the production environment loaded. The runtime check verifies pool limits, Redis round trips, `pg_stat_statements`, and the target of less than 60% PostgreSQL connection usage. The index check also runs representative query plans.

```bash
cd /opt/gnatsupreme/backend
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run verify:performance'
sudo -u gnatsupreme bash -c 'set -a; source /etc/gnatsupreme/backend.env; set +a; npm run performance:slow-queries'
```

Capture the slow-query report immediately before rollout and again after comparable traffic. During the first 24 hours, record every 15 minutes: host CPU and memory, `pm2 list` worker count/restarts, Redis `INFO stats` hit/miss counters and memory, API error rate and p50/p95 latency, plus PostgreSQL active connections, cache hit ratio, and top statements by total time, mean time, and calls. Application logs emit a privacy-safe `slow request` event for requests above `SLOW_REQUEST_THRESHOLD_MS`; it contains route, status, request ID, and authorization scope, but no credentials or personal data.

Keep `DB_POOL_MAX=5` while all services share the VPS. Increase workers or pool sizes only after measurements show connection use stays below 60% of `max_connections`. Benchmark cold-cache, warm-cache, Redis-offline, and pool-pressure cases against an anonymized production-sized restore before deployment. Only add cursor pagination to deep import-row review if telemetry still shows those requests above 500 ms.

## Reference

- `backend/DEPLOYMENT.md` — backend-specific detail (systemd unit, logrotate, PM2 alternative)
- `backend/deploy/` — `gnatsupreme-backend.service`, `gnatsupreme-worker.service`, `nginx.conf`, `logrotate.conf`
- `backend/ecosystem.config.cjs` — PM2 app definitions for `gnatsupreme-backend` (API, cluster) and `gnatsupreme-worker` (BullMQ)
- `backend/.env.production.example` — full list of required backend environment variables
