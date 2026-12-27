import type { ProxyHost, Certificate, AccessListUser, AccessListIpRule } from "@prisma/client";
import { isValidDomain, isValidPort, sanitizeNginxValue, validateNginxDirective } from "@/lib/validation";
import path from "path";
import { staticSiteRoot } from "@/server/static-sites";

// Structured JSON access log every generated server block writes, next to
// all-access.log. The rproxy_json log_format is defined in
// /etc/nginx/conf.d/rproxy-json-log.conf, installed by scripts/setup.sh from
// scripts/nginx/rproxy-json-log.conf — nginx -t fails without it.
export const JSON_ACCESS_LOG_PATH = "/var/log/nginx/rproxy-json-access.log";
export const JSON_ACCESS_LOG = `access_log ${JSON_ACCESS_LOG_PATH} rproxy_json;`;
// The rproxy_json fields, kept in step with the conf.d file by a test — the
// API Gateway's per-Api log_format extends them (api-gateway-config.ts).
export const JSON_LOG_FIELDS =
  '"msec":$msec,"host":"$host","method":"$request_method","uri":"$uri",' +
  '"status":$status,"request_time":$request_time,"body_bytes_sent":$body_bytes_sent,' +
  '"upstream_addr":"$upstream_addr","upstream_status":"$upstream_status",' +
  '"upstream_response_time":"$upstream_response_time","remote_addr":"$remote_addr",' +
  '"x_forwarded_for":"$http_x_forwarded_for","country":"$http_cf_ipcountry",' +
  '"user_agent":"$http_user_agent","referer":"$rproxy_referer"';

// All values placed into nginx config must pass through these escaping
// functions. NEVER interpolate user input directly.

function escapeNginxString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function validateProxyTarget(host: string, port: number): void {
  const ipv4 = /^((25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(25[0-5]|2[0-4]\d|[01]?\d\d?)$/;
  const hostname = /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  if (!ipv4.test(host) && !hostname.test(host) && host !== "localhost") {
    throw new Error(`Invalid forward host: ${host}`);
  }
  if (!isValidPort(port)) {
    throw new Error(`Invalid forward port: ${port}`);
  }
}

function validateDomain(domain: string): void {
  // Strip the wildcard prefix for file-path safety
  const base = domain.startsWith("*.") ? domain.slice(2) : domain;
  if (!isValidDomain(base) && base !== "localhost") {
    throw new Error(`Invalid domain: ${domain}`);
  }
}

export function domainToFilename(domain: string): string {
  // Convert domain to a safe filename (no path traversal possible)
  const safe = domain
    .replace(/^\*\./, "wildcard.")
    .replace(/[^a-zA-Z0-9.-]/g, "_");
  // Final guard — reject anything that looks like a path component
  if (safe.includes("/") || safe.includes("..") || safe.startsWith(".")) {
    throw new Error(`Unsafe domain for filename: ${domain}`);
  }
  return safe;
}

interface AccessListOptions {
  id: string;
  authEnabled: boolean;
  authRealm: string;
  defaultAction: string;
  authUsers: Pick<AccessListUser, "id" | "username">[];
  ipRules: Pick<AccessListIpRule, "address" | "action" | "sortOrder">[];
}

interface GeneratorOptions {
  proxy: ProxyHost;
  certificate: Certificate | null;
  accessList?: AccessListOptions | null;
  configDir?: string;
  // True when a global custom 403 page (Settings → Nginx) is configured —
  // every generated site gets the same error_page/location pair pointing
  // at the shared static file, so 403s from a deny/access-list rule show
  // the admin's page instead of nginx's stock one.
  custom403Enabled?: boolean;
}

export const CUSTOM_403_URI = "/_rproxy_403.html";
export const PAGES_DIR = "/var/lib/rproxy/pages";
export const CUSTOM_403_FILE = path.join(PAGES_DIR, "_rproxy_403.html");

export function generateNginxConfig(opts: GeneratorOptions): string {
  const { proxy, certificate } = opts;

  // ── Validate all inputs before touching config ────────────────────────────
  validateDomain(proxy.domain);
  const isStatic = proxy.hostType === "STATIC";
  if (!isStatic) validateProxyTarget(proxy.forwardHost, proxy.forwardPort);
  const hasBackup = !isStatic && !!proxy.backupHost && proxy.backupPort != null;
  if (hasBackup) validateProxyTarget(proxy.backupHost!, proxy.backupPort!);
  if (!isValidPort(proxy.listenPort)) throw new Error(`Invalid listen port: ${proxy.listenPort}`);

  if (proxy.customLocations && !validateNginxDirective(proxy.customLocations)) {
    throw new Error("Custom location directives contain blocked keywords");
  }
  if (proxy.customServer && !validateNginxDirective(proxy.customServer)) {
    throw new Error("Custom server directives contain blocked keywords");
  }

  // ── Safe interpolation-only variables ─────────────────────────────────────
  const domain = escapeNginxString(sanitizeNginxValue(proxy.domain));
  const forwardScheme = (proxy.forwardScheme ?? "http") as "http" | "https" | "grpc" | "grpcs";
  const forwardHost = escapeNginxString(sanitizeNginxValue(proxy.forwardHost));
  const forwardPort = proxy.forwardPort; // integer, already validated
  const listenPort = proxy.listenPort;   // HTTP port
  const httpsPort  = proxy.httpsPort;    // HTTPS port (used when SSL enabled)

  const sslEnabled = proxy.sslEnabled && certificate?.certPath && certificate?.keyPath;
  const certPath = certificate?.certPath ? path.resolve(certificate.certPath) : null;
  const keyPath = certificate?.keyPath ? path.resolve(certificate.keyPath) : null;
  const chainPath = certificate?.chainPath ? path.resolve(certificate.chainPath) : null;

  const upstreamName = `upstream_${domainToFilename(domain).replace(/\./g, "_")}`;

  const lines: string[] = [];

  // ── Upstream ───────────────────────────────────────────────────────────────
  if (!isStatic) {
    lines.push(`upstream ${upstreamName} {`);
    if (hasBackup) {
      // One failed attempt marks the primary down for 15s; nginx only sends
      // traffic to a `backup` server while every primary is down, and
      // re-probes the primary once fail_timeout expires.
      const backupHost = escapeNginxString(sanitizeNginxValue(proxy.backupHost!));
      lines.push(`    server ${forwardHost}:${forwardPort} max_fails=1 fail_timeout=15s;`);
      lines.push(`    server ${backupHost}:${proxy.backupPort} backup;`);
    } else {
      lines.push(`    server ${forwardHost}:${forwardPort};`);
    }
    // Without this nginx opens a new connection for every request, and each
    // closed one holds a local port for a minute: at about 470 requests a
    // second to one backend the ports run out and visitors get 502.
    // The timeout must be shorter than the backend's own (Node: 5s, Apache:
    // 5s), or a request can be sent on a connection that is just being closed.
    lines.push(`    keepalive 64;`);
    lines.push(`    keepalive_timeout 4s;`);
    lines.push(`}`);
    lines.push(``);
  }

  // ── HTTP block ─────────────────────────────────────────────────────────────
  if (sslEnabled && proxy.forceHttps) {
    lines.push(`server {`);
    lines.push(`    listen ${listenPort};`);
    lines.push(`    listen [::]:${listenPort};`);
    lines.push(`    server_name ${domain};`);
    lines.push(``);
    lines.push(`    # ACME challenge`);
    lines.push(`    location ${isStatic ? "^~ " : ""}/.well-known/acme-challenge/ {`);
    lines.push(`        root /var/www/html;`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    location / {`);
    lines.push(`        return 301 https://$host$request_uri;`);
    lines.push(`    }`);
    lines.push(`}`);
    lines.push(``);
  }

  // ── Main server block ──────────────────────────────────────────────────────
  lines.push(`server {`);

  if (sslEnabled) {
    lines.push(`    listen ${httpsPort} ssl${proxy.http2 ? " http2" : ""};`);
    lines.push(`    listen [::]:${httpsPort} ssl${proxy.http2 ? " http2" : ""};`);
  } else {
    lines.push(`    listen ${listenPort};`);
    lines.push(`    listen [::]:${listenPort};`);
  }

  lines.push(`    server_name ${domain};`);
  lines.push(``);

  // ── Logging ────────────────────────────────────────────────────────────────
  // No `access_log off;` when the per-domain log is disabled: "off" cancels
  // every access_log at this level, including the shared ones below. Any
  // server-level access_log already stops the http-level one inheriting.
  if (proxy.accessLog) {
    lines.push(`    access_log /var/log/nginx/${domainToFilename(domain)}.access.log;`);
  }
  lines.push(`    access_log /var/log/nginx/all-access.log;`);
  lines.push(`    ${JSON_ACCESS_LOG}`);
  if (proxy.errorLog) {
    lines.push(`    error_log /var/log/nginx/${domainToFilename(domain)}.error.log;`);
  }
  lines.push(``);

  // ── SSL certificates ───────────────────────────────────────────────────────
  if (sslEnabled && certPath && keyPath) {
    // Serve the full chain (leaf + intermediate) so clients that don't fetch
    // the intermediate via AIA don't fail closed. Falls back to the leaf-only
    // cert if no chain was recorded.
    lines.push(`    ssl_certificate ${chainPath ?? certPath};`);
    lines.push(`    ssl_certificate_key ${keyPath};`);
    if (chainPath) {
      lines.push(`    ssl_trusted_certificate ${chainPath};`);
    }
    lines.push(`    ssl_protocols TLSv1.2 TLSv1.3;`);
    lines.push(`    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256;`);
    lines.push(`    ssl_prefer_server_ciphers off;`);
    lines.push(`    ssl_session_cache shared:SSL:10m;`);
    lines.push(`    ssl_session_timeout 1d;`);
    lines.push(`    ssl_session_tickets off;`);
    lines.push(`    ssl_stapling on;`);
    lines.push(`    ssl_stapling_verify on;`);
    lines.push(``);
  }

  // ── Security headers ───────────────────────────────────────────────────────
  lines.push(`    add_header X-Frame-Options "SAMEORIGIN" always;`);
  lines.push(`    add_header X-Content-Type-Options "nosniff" always;`);
  lines.push(`    add_header X-XSS-Protection "1; mode=block" always;`);
  lines.push(`    add_header Referrer-Policy "no-referrer-when-downgrade" always;`);
  if (sslEnabled) {
    lines.push(`    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;`);
  }
  lines.push(``);

  // ── Custom server directives (validated, no injection) ─────────────────────
  if (proxy.customServer) {
    lines.push(`    # Custom server directives`);
    proxy.customServer.split("\n").forEach((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        lines.push(`    ${trimmed}`);
      }
    });
    lines.push(``);
  }

  // ── Custom 403 page (global, Settings → Nginx) ─────────────────────────────
  if (opts.custom403Enabled) {
    lines.push(`    error_page 403 ${CUSTOM_403_URI};`);
    lines.push(`    location = ${CUSTOM_403_URI} {`);
    lines.push(`        root ${PAGES_DIR};`);
    lines.push(`        internal;`);
    lines.push(`    }`);
    lines.push(``);
  }

  if (isStatic && proxy.staticRevision) {
    lines.push(`    root "${staticSiteRoot(proxy.id, proxy.staticRevision)}";`);
    lines.push(`    index index.html;`);
    lines.push(`    autoindex off;`);
    lines.push(`    disable_symlinks on;`);
    lines.push(`    location ~ /\\. { deny all; }`);
  }

  // ── Location block ─────────────────────────────────────────────────────────
  lines.push(`    location / {`);

  // ── Access list ───────────────────────────────────────────────────────────
  if (opts.accessList) {
    const al = opts.accessList;
    if (al.authEnabled && al.authUsers.length > 0) {
      const realm = escapeNginxString(sanitizeNginxValue(al.authRealm || "Restricted"));
      lines.push(`        auth_basic "${realm}";`);
      lines.push(`        auth_basic_user_file /etc/nginx/access-lists/${al.id}.htpasswd;`);
    }
    // The catch-all only makes sense relative to explicit rules — the UI
    // itself hides the default-action selector until at least one rule
    // exists, so a list with zero ipRules has no IP restriction at all
    // (Basic Auth above still applies independently). Emitting a catch-all
    // here regardless of rule count previously broke auth-only access
    // lists: defaultAction defaults to "deny" in the DB, a value the admin
    // never saw or chose, and it ended up denying every IP outright.
    if (al.ipRules.length > 0) {
      const sorted = [...al.ipRules].sort((a, b) => a.sortOrder - b.sortOrder);
      for (const rule of sorted) {
        const addr = sanitizeNginxValue(rule.address);
        if (addr) lines.push(`        ${rule.action === "allow" ? "allow" : "deny"} ${addr};`);
      }
      // A denylist (rules that only deny specific addresses) with a
      // hardcoded "deny all" here would block everyone, not just the
      // listed addresses — the default action makes the catch-all match
      // what the admin actually configured.
      lines.push(`        ${al.defaultAction === "allow" ? "allow" : "deny"} all;`);
    }
    if ((al.authEnabled && al.authUsers.length > 0) || al.ipRules.length > 0) {
      lines.push(``);
    }
  }

  const isGrpc = forwardScheme === "grpc" || forwardScheme === "grpcs";

  if (isStatic) {
    lines.push(proxy.staticRevision
      ? `        try_files $uri $uri/ ${proxy.spaFallback ? "/index.html" : "=404"};`
      : `        return 503;`);
  } else if (isGrpc) {
    lines.push(`        grpc_pass ${forwardScheme}://${upstreamName};`);
    lines.push(`        grpc_set_header Host $host;`);
    lines.push(`        grpc_set_header X-Real-IP $remote_addr;`);
    lines.push(`        grpc_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`);
    lines.push(`        grpc_set_header X-Forwarded-Proto $scheme;`);
    if (hasBackup) {
      lines.push(`        grpc_connect_timeout 3s;`);
      lines.push(`        grpc_next_upstream error timeout http_502 http_503;`);
    }
    if (forwardScheme === "grpcs") {
      lines.push(``);
      lines.push(`        grpc_ssl_verify off;`);
    }
  } else {
    lines.push(`        proxy_pass ${forwardScheme}://${upstreamName};`);
    lines.push(`        proxy_http_version 1.1;`);
    if (proxy.websocket) {
      // Hardcoding "Connection: upgrade" would send it on every request, even
      // plain ones with no Upgrade header -- some upstreams (e.g. mailcow's
      // nginx) reject that contradictory pair with 400 Bad Request. Only set
      // it to "upgrade" when the client actually asked to upgrade. Otherwise
      // it is left out, since "close" would stop upstream keepalive.
      lines.push(`        proxy_set_header Upgrade $http_upgrade;`);
      lines.push(`        set $connection_upgrade "";`);
      lines.push(`        if ($http_upgrade) {`);
      lines.push(`            set $connection_upgrade upgrade;`);
      lines.push(`        }`);
      lines.push(`        proxy_set_header Connection $connection_upgrade;`);
    } else {
      lines.push(`        proxy_set_header Connection "";`);
    }
    lines.push(`        proxy_set_header Host $host;`);
    lines.push(`        proxy_set_header X-Real-IP $remote_addr;`);
    lines.push(`        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`);
    lines.push(`        proxy_set_header X-Forwarded-Proto $scheme;`);
    lines.push(`        proxy_set_header X-Forwarded-Host $host;`);
    lines.push(`        proxy_set_header X-Forwarded-Port $server_port;`);
    lines.push(``);
    // Nginx rejects repeated buffering and timeout settings in one location.
    // Validation confines nested location braces to their own line boundaries.
    const overrides = new Set<string>();
    let depth = 0;
    for (const raw of (proxy.customLocations ?? "").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.includes("{")) depth++;
      else if (line === "}") depth--;
      else if (depth === 0) overrides.add(line.split(/\s+/, 1)[0]!);
    }
    const locationDefault = (name: string, value: string) => {
      if (!overrides.has(name)) lines.push(`        ${name} ${value};`);
    };
    locationDefault("proxy_buffering", "off");
    locationDefault("proxy_request_buffering", "off");
    // Fail over quickly when a backup is available.
    locationDefault("proxy_connect_timeout", hasBackup ? "3s" : "60s");
    if (hasBackup) {
      lines.push(`        proxy_next_upstream error timeout http_502 http_503;`);
    }
    locationDefault("proxy_send_timeout", "60s");
    locationDefault("proxy_read_timeout", "60s");
    if (forwardScheme === "https") {
      lines.push(``);
      lines.push(`        proxy_ssl_verify off;`);
      // Some upstreams (e.g. mailcow's nginx) route by SNI/Host and reject
      // requests whose TLS SNI doesn't match the Host header with 400 Bad
      // Request. Without this, nginx sends no meaningful SNI when proxying
      // to a named upstream block.
      lines.push(`        proxy_ssl_server_name on;`);
      lines.push(`        proxy_ssl_name ${domain};`);
    }
  }

  // ── Custom headers (validated key=value pairs) ────────────────────────────
  if (!isStatic && proxy.customHeaders) {
    let headers: Record<string, string> = {};
    try {
      headers = JSON.parse(proxy.customHeaders) as Record<string, string>;
    } catch {
      // ignore invalid JSON
    }
    for (const [key, value] of Object.entries(headers)) {
      const safeKey = sanitizeNginxValue(key);
      const safeValue = sanitizeNginxValue(value);
      if (safeKey && safeValue) {
        lines.push(`        proxy_set_header ${safeKey} "${escapeNginxString(safeValue)}";`);
      }
    }
  }

  // ── Custom location directives ─────────────────────────────────────────────
  if (proxy.customLocations) {
    lines.push(``);
    lines.push(`        # Custom location directives`);
    proxy.customLocations.split("\n").forEach((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        lines.push(`        ${trimmed}`);
      }
    });
  }

  lines.push(`    }`);
  lines.push(``);

  // ── ACME challenge location (keep even without force-https) ───────────────
  if (!(sslEnabled && proxy.forceHttps)) {
    lines.push(`    location ${isStatic ? "^~ " : ""}/.well-known/acme-challenge/ {`);
    lines.push(`        root /var/www/html;`);
    lines.push(`    }`);
    lines.push(``);
  }

  lines.push(`}`);

  return lines.join("\n");
}
