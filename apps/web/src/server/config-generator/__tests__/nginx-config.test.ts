import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { generateNginxConfig, domainToFilename, JSON_LOG_FIELDS } from "../nginx-config";
import type { ProxyHost } from "@prisma/client";

function makeProxy(overrides: Partial<ProxyHost> = {}): ProxyHost {
  return {
    id: "p1",
    domain: "example.com",
    forwardScheme: "http",
    forwardHost: "10.0.0.5",
    forwardPort: 8080,
    listenPort: 80,
    httpsPort: 443,
    sslEnabled: false,
    forceHttps: false,
    http2: false,
    websocket: false,
    accessLog: true,
    errorLog: true,
    customLocations: null,
    customServer: null,
    customHeaders: null,
    status: "ACTIVE",
    enabled: true,
    configPath: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    certificateId: null,
    accessListId: null,
    ...overrides,
  } as ProxyHost;
}

describe("generateNginxConfig — access list default action", () => {
  it("appends 'deny all' for an allowlist (only allow rules, default deny)", () => {
    const config = generateNginxConfig({
      proxy: makeProxy(),
      certificate: null,
      accessList: {
        id: "al1",
        authEnabled: false,
        authRealm: "Restricted",
        defaultAction: "deny",
        authUsers: [],
        ipRules: [{ address: "1.2.3.4", action: "allow", sortOrder: 0 }],
      },
    });
    expect(config).toContain("allow 1.2.3.4;");
    expect(config).toContain("deny all;");
  });

  it("appends 'allow all' for a denylist (only deny rules, default allow) — regression for #10", () => {
    const config = generateNginxConfig({
      proxy: makeProxy(),
      certificate: null,
      accessList: {
        id: "al1",
        authEnabled: false,
        authRealm: "Restricted",
        defaultAction: "allow",
        authUsers: [],
        ipRules: [{ address: "9.9.9.9", action: "deny", sortOrder: 0 }],
      },
    });
    expect(config).toContain("deny 9.9.9.9;");
    expect(config).toContain("allow all;");
    // Must not fall back to the old hardcoded behavior that blocked everyone
    expect(config).not.toContain("deny all;");
  });

  it("applies no IP restriction when an access list has zero rules — auth-only lists must not be locked out", () => {
    const config = generateNginxConfig({
      proxy: makeProxy(),
      certificate: null,
      accessList: {
        id: "al1",
        authEnabled: true,
        authRealm: "Restricted",
        defaultAction: "deny",
        authUsers: [{ id: "u1", username: "admin" }],
        ipRules: [],
      },
    });
    expect(config).toContain("auth_basic ");
    expect(config).not.toContain("allow ");
    expect(config).not.toContain("deny ");
  });
});

describe("generateNginxConfig — custom 403 page", () => {
  it("omits the error_page directive when no custom 403 is configured", () => {
    const config = generateNginxConfig({ proxy: makeProxy(), certificate: null });
    expect(config).not.toContain("error_page 403");
  });

  it("adds error_page + internal location when enabled", () => {
    const config = generateNginxConfig({ proxy: makeProxy(), certificate: null, custom403Enabled: true });
    expect(config).toContain("error_page 403 /_rproxy_403.html;");
    expect(config).toContain("location = /_rproxy_403.html {");
    expect(config).toContain("internal;");
  });
});

describe("generateNginxConfig — custom directive validation", () => {
  it("rejects custom server directives that try to close the server block", () => {
    expect(() =>
      generateNginxConfig({
        proxy: makeProxy({ customServer: "return 200 'ok'; } server { listen 9999;" }),
        certificate: null,
      })
    ).toThrow(/blocked keywords/);
  });

  it("accepts a plain single-line custom directive", () => {
    const config = generateNginxConfig({
      proxy: makeProxy({ customServer: "add_header X-Test 'yes';" }),
      certificate: null,
    });
    expect(config).toContain("add_header X-Test 'yes';");
  });
});

describe("generateNginxConfig — JSON access log", () => {
  it("writes the rproxy_json access log even when the per-domain access log is off", () => {
    for (const accessLog of [true, false]) {
      const config = generateNginxConfig({ proxy: makeProxy({ accessLog }), certificate: null });
      expect(config).toContain("access_log /var/log/nginx/rproxy-json-access.log rproxy_json;");
      expect(config).toContain("access_log /var/log/nginx/all-access.log;");
      // "off" would cancel the shared logs on the same level.
      expect(config).not.toContain("access_log off;");
    }
  });
});

describe("JSON_LOG_FIELDS", () => {
  it("matches the rproxy_json log_format in scripts/nginx/rproxy-json-log.conf", () => {
    const conf = readFileSync(path.resolve(__dirname, "../../../../../../scripts/nginx/rproxy-json-log.conf"), "utf-8");
    const block = conf.slice(conf.indexOf("log_format rproxy_json"), conf.indexOf(";", conf.indexOf("log_format rproxy_json")));
    const format = [...block.matchAll(/'([^']*)'/g)].map(m => m[1]).join("");
    expect(format).toBe(`{${JSON_LOG_FIELDS}}`);
  });
});

describe("domainToFilename", () => {
  it("rejects path traversal attempts", () => {
    expect(() => domainToFilename("../../etc/passwd")).toThrow();
  });

  it("converts a wildcard domain to a safe filename", () => {
    expect(domainToFilename("*.example.com")).toBe("wildcard.example.com");
  });
});

describe("static websites", () => {
  const revision = "00000000-0000-0000-0000-000000000000";
  it("serves static files without an upstream and preserves access controls", () => {
    const config = generateNginxConfig({
      proxy: makeProxy({ hostType: "STATIC", staticRevision: revision }), certificate: null,
      accessList: { id: "al1", authEnabled: true, authRealm: "Private", defaultAction: "deny", authUsers: [{ id: "u1", username: "admin" }], ipRules: [{ address: "127.0.0.1", action: "allow", sortOrder: 0 }] },
    });
    expect(config).toContain(`/var/lib/rproxy/static-sites/p1/${revision}`);
    expect(config).toContain("try_files $uri $uri/ =404;");
    expect(config).toContain("auth_basic");
    expect(config).toContain("deny all;");
    expect(config).toContain("disable_symlinks on;");
    expect(config).toContain("location ~ /\\. { deny all; }");
    expect(config).not.toContain("proxy_pass");
    expect(config).not.toContain("upstream ");
  });
  it("supports SPA routing and handles empty sites", () => {
    expect(generateNginxConfig({ proxy: makeProxy({ hostType: "STATIC", staticRevision: revision, spaFallback: true }), certificate: null })).toContain("try_files $uri $uri/ /index.html;");
    expect(generateNginxConfig({ proxy: makeProxy({ hostType: "STATIC", staticRevision: null }), certificate: null })).toContain("return 503;");
  });
  it("rejects roots containing traversal or nginx injection", () => {
    expect(() => generateNginxConfig({ proxy: makeProxy({ hostType: "STATIC", staticRevision: "../../secret" }), certificate: null })).toThrow();
  });
  it("keeps ACME available when Force HTTPS has no certificate", () => {
    expect(generateNginxConfig({ proxy: makeProxy({ hostType: "STATIC", forceHttps: true }), certificate: null })).toContain("location ^~ /.well-known/acme-challenge/");
  });
});

describe("upstream keepalive", () => {
  const upstreamOf = (overrides: Partial<ProxyHost>) => {
    const config = generateNginxConfig({ proxy: makeProxy(overrides), certificate: null, accessList: null });
    return { config, upstream: config.slice(config.indexOf("upstream "), config.indexOf("}")) };
  };

  it("reuses connections, and drops idle ones before the backend does", () => {
    for (const overrides of [{}, { backupHost: "10.0.0.6", backupPort: 80 }]) {
      const { upstream } = upstreamOf(overrides);
      expect(upstream).toContain("keepalive 64;");
      expect(upstream).toContain("keepalive_timeout 4s;");
      expect(upstream.lastIndexOf("server ")).toBeLessThan(upstream.indexOf("keepalive 64;"));
    }
  });

  it("does not close the connection after ordinary requests to WebSocket hosts", () => {
    const { config } = upstreamOf({ websocket: true });
    expect(config).toContain('set $connection_upgrade "";');
    expect(config).toContain("set $connection_upgrade upgrade;");
    expect(config).not.toContain("$connection_upgrade close");
  });
});

describe("backup upstream", () => {
  it("renders a single plain server when no backup is set", () => {
    const config = generateNginxConfig({ proxy: makeProxy(), certificate: null });
    expect(config).toContain("    server 10.0.0.5:8080;\n    keepalive 64;\n    keepalive_timeout 4s;\n}");
    expect(config).not.toContain("backup;");
    expect(config).toContain("proxy_connect_timeout 60s;");
  });

  it("adds a backup server with fast failover", () => {
    const config = generateNginxConfig({
      proxy: makeProxy({ backupHost: "10.0.0.6", backupPort: 8006 }), certificate: null,
    });
    expect(config).toContain("server 10.0.0.5:8080 max_fails=1 fail_timeout=15s;");
    expect(config).toContain("server 10.0.0.6:8006 backup;");
    expect(config).toContain("proxy_connect_timeout 3s;");
    expect(config).toContain("proxy_next_upstream error timeout http_502 http_503;");
  });

  it("rejects an invalid backup host", () => {
    expect(() => generateNginxConfig({
      proxy: makeProxy({ backupHost: "evil; include /etc/passwd", backupPort: 80 }), certificate: null,
    })).toThrow(/Invalid forward host/);
  });
});

describe("load-balanced upstream", () => {
  const twoNodes = { extraUpstreams: [{ host: "10.0.0.7", port: 8080, weight: 1 }] };
  const upstreamOf = (overrides: Partial<ProxyHost>) => {
    const config = generateNginxConfig({ proxy: makeProxy(overrides), certificate: null });
    return { config, upstream: config.slice(config.indexOf("upstream "), config.indexOf("}")) };
  };

  it("renders every node with fast failover, round robin by default", () => {
    const { config, upstream } = upstreamOf(twoNodes);
    expect(upstream).toContain("    server 10.0.0.5:8080 max_fails=1 fail_timeout=15s;\n    server 10.0.0.7:8080 max_fails=1 fail_timeout=15s;");
    expect(upstream).not.toMatch(/least_conn|ip_hash/);
    expect(config).toContain("proxy_connect_timeout 3s;");
    expect(config).toContain("proxy_next_upstream error timeout http_502 http_503;");
  });

  it("puts the method before keepalive and renders weights other than 1", () => {
    const { upstream } = upstreamOf({
      lbMethod: "least_conn", forwardWeight: 3,
      extraUpstreams: [{ host: "node2.lan", port: 9000, weight: 1 }],
    });
    expect(upstream.indexOf("least_conn;")).toBeLessThan(upstream.indexOf("server "));
    expect(upstream).toContain("server 10.0.0.5:8080 weight=3 max_fails=1 fail_timeout=15s;");
    expect(upstream).toContain("server node2.lan:9000 max_fails=1 fail_timeout=15s;");
    expect(upstream.lastIndexOf("server ")).toBeLessThan(upstream.indexOf("keepalive 64;"));
  });

  it("ignores the method while there is a single node", () => {
    expect(upstreamOf({ lbMethod: "ip_hash" }).upstream).not.toContain("ip_hash");
  });

  it("keeps a backup server after the nodes", () => {
    const { upstream } = upstreamOf({ ...twoNodes, backupHost: "10.0.0.9", backupPort: 80 });
    expect(upstream.indexOf("10.0.0.7")).toBeLessThan(upstream.indexOf("server 10.0.0.9:80 backup;"));
  });

  it("rejects ip_hash with a backup, bad nodes and bad weights", () => {
    const gen = (o: Partial<ProxyHost>) => () => generateNginxConfig({ proxy: makeProxy(o), certificate: null });
    expect(gen({ ...twoNodes, lbMethod: "ip_hash", backupHost: "10.0.0.9", backupPort: 80 })).toThrow(/ip_hash/);
    expect(gen({ extraUpstreams: [{ host: "x; include /etc/passwd", port: 80 }] })).toThrow(/Invalid forward host/);
    expect(gen({ extraUpstreams: [{ host: "10.0.0.7", port: 70000 }] })).toThrow(/Invalid forward port/);
    expect(gen({ extraUpstreams: [{ host: "10.0.0.7", port: 80, weight: 0 }] })).toThrow(/weight/);
    expect(gen({ extraUpstreams: "10.0.0.7:80" })).toThrow(/array/);
    expect(gen({ ...twoNodes, lbMethod: "random two" })).toThrow(/load balancing method/);
  });
});

describe("offline page", () => {
  it("serves the built-in page as a 503 when nginx gets no answer", () => {
    const config = generateNginxConfig({ proxy: makeProxy({ offlinePage: true }), certificate: null });
    expect(config).toContain("error_page 502 504 =503 /_rproxy_offline.html;");
    expect(config).toMatch(/location = \/_rproxy_offline\.html \{\n\s+root \/var\/lib\/rproxy\/pages;\n\s+internal;/);
  });

  it("is off by default and skipped for gRPC", () => {
    expect(generateNginxConfig({ proxy: makeProxy(), certificate: null })).not.toContain("_rproxy_offline");
    expect(generateNginxConfig({
      proxy: makeProxy({ offlinePage: true, forwardScheme: "grpc" }), certificate: null,
    })).not.toContain("_rproxy_offline");
  });
});

describe("proxy_next_upstream on hosts with failover", () => {
  const DEFAULT_LINE = "proxy_next_upstream error timeout http_502 http_503;";
  const setups: [string, Partial<ProxyHost>][] = [
    ["a backup server", { backupHost: "10.0.0.6", backupPort: 8006 }],
    ["extra upstreams", { extraUpstreams: [{ host: "10.0.0.7", port: 8080, weight: 1 }] }],
  ];
  const generate = (overrides: Partial<ProxyHost>) =>
    generateNginxConfig({ proxy: makeProxy(overrides), certificate: null });
  const directives = (config: string) => config.match(/^\s*proxy_next_upstream .*$/gm)?.map((l) => l.trim());

  it.each(setups)("writes the default with %s", (_name, setup) => {
    expect(directives(generate(setup))).toEqual([DEFAULT_LINE]);
  });

  it.each(setups)("lets a custom location setting replace it with %s", (_name, setup) => {
    const config = generate({ ...setup, customLocations: "proxy_next_upstream error timeout;" });
    expect(directives(config)).toEqual(["proxy_next_upstream error timeout;"]);
  });

  it("keeps the default when the setting is commented out or in a nested location", () => {
    const config = generate({
      backupHost: "10.0.0.6", backupPort: 8006,
      customLocations: "# proxy_next_upstream off;\nlocation /nested/ {\n  proxy_next_upstream off;\n}",
    });
    expect(directives(config)).toEqual([DEFAULT_LINE, "proxy_next_upstream off;"]);
  });
});

describe("grpc_next_upstream on hosts with failover", () => {
  const generate = (customLocations: string | null) => generateNginxConfig({
    proxy: makeProxy({ forwardScheme: "grpc", backupHost: "10.0.0.6", backupPort: 8006, customLocations }),
    certificate: null,
  });
  const directives = (config: string) => config.match(/^\s*grpc_next_upstream .*$/gm)?.map((l) => l.trim());

  it("writes the default", () => {
    expect(directives(generate(null))).toEqual(["grpc_next_upstream error timeout http_502 http_503;"]);
  });

  it("lets a custom location setting replace it", () => {
    expect(directives(generate("grpc_next_upstream error timeout;"))).toEqual(["grpc_next_upstream error timeout;"]);
  });
});

it("overrides buffering and timeouts only in the matching location", () => {
  const proxy = makeProxy({ customLocations: `
    proxy_buffering on;
    proxy_request_buffering on;
    proxy_read_timeout 90s;
    proxy_connect_timeout 10s;
    # proxy_send_timeout 15s;
    location /nested/ {
      proxy_send_timeout 20s;
    }
  ` });
  const config = generateNginxConfig({ proxy, certificate: null });
  expect(config).toContain("proxy_buffering on;");
  expect(config).not.toMatch(/proxy_(request_)?buffering off;/);
  expect(config).not.toMatch(/proxy_(read|connect)_timeout 60s;/);
  expect(config).toContain("proxy_send_timeout 60s;");
});
