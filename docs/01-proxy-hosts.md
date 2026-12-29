# Proxy Hosts

A Proxy Host maps a public domain to a backend service — the core feature of rproxy. Create one from **Proxies → Add Proxy Host**.

## Fields

| Field | Notes |
|---|---|
| **Domain Name** | Required, unique. Accepts a normal domain, a wildcard (`*.example.com`), or `localhost`. Max 253 characters. **Cannot be changed after creation** — create a new host instead. |
| **Scheme** | `http`, `https`, `grpc`, or `grpcs` — the protocol rproxy uses to talk to the backend. Default `http`. |
| **Forward Hostname / IP** | The backend target — a hostname, IPv4 address, or `localhost`. |
| **Forward Port** | 1–65535, required. |
| **Load balancing → Add node** | Optional further backend nodes (host, port, weight 1–100, at most 15 besides the forward host). The forward host is node 1, and every node uses the same scheme. Each node is a `server` in the site's `upstream` block: one failed attempt (connection error, timeout, or 502/503) skips that node for 15s, the request is retried on the next node, and `proxy_connect_timeout` drops to 3s. Only idempotent requests are retried: nginx does not resend a POST. The health check probes every node: the host is UP while any node answers, and nodes that are down are named in the check's error. |
| **Load balancing → Method** | Shown once there are 2+ nodes. **Round robin** (default) takes turns, weighted. **Least connections** (`least_conn`) picks the least busy node. **IP hash** (`ip_hash`) keeps each visitor's IP on one node, for apps that keep sessions in a node's memory. It cannot be combined with a backup server, because nginx refuses that. |
| **Offline page** | When no node (and no backup) answers, serve rproxy's built-in bilingual "temporarily unavailable" page with status 503 instead of nginx's 502 Bad Gateway. The page reloads itself every 30s. It catches only nginx's own 502/504; error pages your backend sends itself pass through unchanged, and 503 is not caught, since rate-limit rejections use it too. The page lives at `/var/lib/rproxy/pages/_rproxy_offline.html` and is rewritten on every deploy of a host that uses it. HTTP/HTTPS schemes only. |
| **Backup Hostname / IP + Port** | Optional failover target, rendered as a `backup` server in the site's `upstream` block. nginx only sends traffic there while every node is down: one failed attempt (connection error, timeout, or 502/503) marks the primary down for 15s, after which it is retried. When set, `proxy_connect_timeout` drops to 3s so failover happens quickly. Uses the same scheme as the primary. |
| **Listen Port** | Port nginx listens on for plain HTTP. Default 80. |
| **HTTPS Port** | Port nginx listens on when SSL is enabled. Default 443. |
| **Enable SSL** | Turns on HTTPS — but only takes effect once a **Certificate with an actually issued cert/key** is also attached. Toggling this on without a valid certificate silently leaves the site on plain HTTP with no error. |
| **Force HTTPS** | 301-redirects all HTTP traffic to HTTPS (the ACME challenge path is exempted so renewals keep working). |
| **HTTP/2** | Only has an effect when SSL is also enabled — enabling it without SSL is a silent no-op. |
| **WebSocket Support** | Adds `Upgrade`/`Connection` header handling, applied only when the client actually sent an `Upgrade` header (not unconditionally) — this avoids breaking backends that reject a hardcoded `Connection: upgrade` on ordinary requests. |
| **Access Logging** | Per-domain access log file toggle. Regardless of this setting, every request is *also* always written to a shared `/var/log/nginx/all-access.log` — this toggle only controls the extra per-domain file. Every request is also written as one JSON object per line to `/var/log/nginx/rproxy-json-access.log` (format `rproxy_json`, defined in `scripts/nginx/rproxy-json-log.conf`, installed to `conf.d` by `setup.sh`; no query strings) for log shippers. |
| **Error Logging** | Per-domain error log file toggle, on by default. |
| **Custom Location Directives** | Free-text nginx directives (one per line, max 4096 characters) injected inside the `location / { }` block. Available as a raw textarea or a curated preset dropdown (`proxy_set_header`, `add_header`, `proxy_cache`, `proxy_cache_valid`, `proxy_read_timeout`, `proxy_connect_timeout`, `proxy_send_timeout`, `client_max_body_size`, `proxy_buffering`, `try_files`, `limit_req`, `allow`, `deny`). See **Security** below for restrictions. |
| **Custom Server Directives** | Same mechanism, injected inside the `server { }` block. Preset dropdown: `error_page`, `client_max_body_size`, `keepalive_timeout`, `server_tokens`, `add_header`, `proxy_set_header`, `limit_conn`, `large_client_header_buffers`. |
| **SSL Certificate** | Dropdown of certificates from the Certificates page, with an "Issue New" shortcut. |
| **Access List** | Optional — attaches IP/Basic-Auth restrictions from an existing Access List (see [Access Lists](03-access-lists.md)). |
| **Cloudflare Proxy toggle** | Only shown when the host already has a Cloudflare-managed DNS record — flips the "orange cloud" proxied flag in place. |

## Always-on behavior (no toggle)

- Security response headers — `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `X-XSS-Protection`, `Referrer-Policy`, plus HSTS when SSL is on — are added to every proxy host automatically.
- Both proxy buffering and request buffering default to off. Connect, send, and read timeouts default to 60 seconds. With a backup server or more than one node, the connect timeout defaults to 3 seconds. Override these settings in Custom Location Directives, one per line.
- `/.well-known/acme-challenge/` is always served, even without Force HTTPS, so Let's Encrypt issuance/renewal keeps working.
- Forwarding to an `https` (or `grpcs`) backend does **not verify the backend's TLS certificate** (`proxy_ssl_verify off` / `grpc_ssl_verify off`) and forces the outbound SNI to the proxy's own domain. This exists to work around backends that reject a mismatched SNI/Host header, but it means backend TLS here is opportunistic, not authenticated — don't rely on it to detect a spoofed/MITM'd backend on an untrusted network path.
- If **Settings → Nginx → Custom 403 Page** has content, it's automatically wired into every proxy host's config (see [Default Page & Error Pages](04-default-page-and-error-pages.md)).

## Validation

- Ports must be 1–65535. **Listen Port and HTTPS Port can't equal the port rproxy itself listens on** — the app rejects this with an explanatory error, since nginx can't bind a port the app process already owns.
- Custom Location/Server Directives: max 4096 characters each, checked against a security blocklist before anything is written to disk — see below.
- Domain must be unique across all proxy hosts.

## Security: Custom Directives

Custom Location/Server Directives are validated before they reach nginx config:

- **Rejected outright** (case-insensitive) if they contain `perl_set`, `set_by_lua`, `content_by_lua`, `access_by_lua`, `rewrite_by_lua`, any `include ` directive, or `load_module` — these could otherwise be used for arbitrary code execution or arbitrary file disclosure via nginx.
- **Braces are restricted, not banned**: any opening brace must start a well-formed `location <path> { ... }` block, every close must be a bare `}`, and nesting must return to exactly zero. This blocks tricks like closing the enclosing block early or opening an unrelated `server` block, without disallowing legitimate nested `location` blocks entirely.

Treat this field as admin-only and semi-trusted — the blocklist catches the well-known dangerous directives, but it's still raw nginx config, not a fully sandboxed DSL.

## External setup required

- **DNS**: point the domain's A/AAAA record at the server's public IP. This happens automatically only if Cloudflare Auto-DNS is enabled (see [Notifications & Integrations](08-notifications-cloudflare-ddns.md)).
- **Firewall**: allow inbound TCP on the Listen Port (default 80) and, if SSL is enabled, the HTTPS Port (default 443). Port 80 must stay reachable for HTTP-01 ACME challenges even if Force HTTPS is on.

## Static websites

Select **Host type → Static website** when adding or editing a host. Backend fields are replaced by **Website files**:

- **HTML file** uploads one `.html` or `.htm` file and serves it as `index.html`.
- **Website folder** uploads a folder containing `index.html` at its root, preserving subfolders and relative paths for CSS, JavaScript, images, and other assets.
- Each upload replaces the complete site. Editing settings without selecting files keeps the current upload.
- Enable **SPA fallback to index.html** for client-side routing. Otherwise missing paths return 404. Directory listing is disabled.

Uploads allow up to 2000 files and 50 MB total. Hidden files, unsafe paths, duplicate paths, and file/folder conflicts are rejected. File and folder names may contain letters, numbers, spaces, underscores, parentheses, and `@+.,-`. An empty static host returns 503 until its first successful upload.

Nginx serves files directly from `/var/lib/rproxy/static-sites/<host-id>/<revision>`. Uploads are written into a new version before nginx configuration is tested and reloaded. Failed configuration deployments preserve the previous site. Previous successful versions are retained until the host is deleted, to keep files available to nginx workers finishing requests. Deletion removes uploaded versions when nginx cleanup succeeds.

HTTPS, certificates, access lists, logging, and Cloudflare DNS work as for reverse proxy hosts. Health checks probe the site's local nginx listener. Uploaded files are served as static content; server-side scripts are not executed.

For an existing installation, apply the updated Prisma schema using the normal update process (`prisma db push`), rebuild, and restart the app. The static-sites directory is created by the app under the existing rproxy-owned `/var/lib/rproxy` directory; no privileged helper changes are required.
