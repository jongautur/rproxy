import { describe, it, expect } from "vitest";
import {
  validateNginxDirective, sanitizeNginxValue, isValidDomain, isValidPort,
  checkUpstreamConfig, mergeUpstreamFields, proxyHostSchema,
} from "../validation";

describe("validateNginxDirective", () => {
  it("allows a plain single-line directive", () => {
    expect(validateNginxDirective('proxy_set_header X-Real-IP $remote_addr;')).toBe(true);
  });

  it("blocks lua/perl exec directives", () => {
    expect(validateNginxDirective("content_by_lua_block { ngx.say('x') }")).toBe(false);
    expect(validateNginxDirective("perl_set $foo 'sub {}'")).toBe(false);
  });

  it("blocks include directives", () => {
    expect(validateNginxDirective("include /etc/passwd;")).toBe(false);
  });

  it("blocks braces that don't form a bare location-block open/close", () => {
    expect(validateNginxDirective("return 200 'ok'; }")).toBe(false);
    expect(validateNginxDirective("if ($http_x = 1) { return 403; }")).toBe(false);
    expect(validateNginxDirective("} server { listen 8080; ")).toBe(false);
  });

  it("blocks unbalanced or premature context-closing braces", () => {
    expect(validateNginxDirective("location /x/ {\nproxy_pass http://up;")).toBe(false); // never closed
    expect(validateNginxDirective("}\nlocation /x/ {\n}")).toBe(false); // closes before opening
  });

  it("allows a well-formed nested location block", () => {
    const block = [
      "location /socket.io/ {",
      "    proxy_pass http://192.168.1.13:80;",
      "    proxy_http_version 1.1;",
      "    proxy_set_header Upgrade $http_upgrade;",
      "    proxy_set_header Connection \"upgrade\";",
      "}",
    ].join("\n");
    expect(validateNginxDirective(block)).toBe(true);
  });
});

describe("sanitizeNginxValue", () => {
  it("strips characters that could break out of a quoted config value", () => {
    expect(sanitizeNginxValue('foo"; deny all; #')).toBe("foo deny all #");
    expect(sanitizeNginxValue("normal-host.example.com")).toBe("normal-host.example.com");
  });
});

describe("isValidDomain / isValidPort", () => {
  it("accepts ordinary domains and rejects garbage", () => {
    expect(isValidDomain("example.com")).toBe(true);
    expect(isValidDomain("sub.example.com")).toBe(true);
    expect(isValidDomain("not a domain")).toBe(false);
  });

  it("bounds ports to the valid range", () => {
    expect(isValidPort(80)).toBe(true);
    expect(isValidPort(65535)).toBe(true);
    expect(isValidPort(0)).toBe(false);
    expect(isValidPort(70000)).toBe(false);
  });
});

describe("checkUpstreamConfig", () => {
  const base = { forwardHost: "10.0.0.5", forwardPort: 8080 };

  it("accepts a plain host and a two-node host with a backup", () => {
    expect(checkUpstreamConfig(base)).toBeNull();
    expect(checkUpstreamConfig({
      ...base, extraUpstreams: [{ host: "10.0.0.6", port: 8080 }], backupHost: "10.0.0.9", backupPort: 80,
    })).toBeNull();
  });

  it("needs backup host and port together", () => {
    expect(checkUpstreamConfig({ ...base, backupHost: "10.0.0.9", backupPort: null })).toMatch(/together/);
  });

  it("rejects a backup with ip_hash", () => {
    expect(checkUpstreamConfig({ ...base, lbMethod: "ip_hash", backupHost: "10.0.0.9", backupPort: 80 })).toMatch(/IP hash/);
  });

  it("rejects a node listed twice, case-insensitively", () => {
    expect(checkUpstreamConfig({ ...base, extraUpstreams: [{ host: "10.0.0.5", port: 8080 }] })).toMatch(/more than once/);
    expect(checkUpstreamConfig({
      forwardHost: "Node1.lan", forwardPort: 80, backupHost: "node1.lan", backupPort: 80,
    })).toMatch(/more than once/);
  });

  it("checks a PATCH against the stored host", () => {
    const stored = { ...base, backupHost: "10.0.0.9", backupPort: 80, extraUpstreams: [{ host: "10.0.0.6", port: 8080 }], lbMethod: "round_robin" };
    expect(checkUpstreamConfig(mergeUpstreamFields(stored, { lbMethod: "ip_hash" }))).toMatch(/IP hash/);
    expect(checkUpstreamConfig(mergeUpstreamFields(stored, { lbMethod: "ip_hash", backupHost: null, backupPort: null }))).toBeNull();
    expect(checkUpstreamConfig(mergeUpstreamFields(stored, { forwardHost: "10.0.0.6" }))).toMatch(/more than once/);
  });
});

describe("proxyHostSchema load balancing", () => {
  const valid = { domain: "lb.example.com", forwardHost: "10.0.0.5", forwardPort: 8080 };

  it("defaults to a single round-robin node without the offline page", () => {
    const r = proxyHostSchema.parse(valid);
    expect(r).toMatchObject({ extraUpstreams: [], forwardWeight: 1, lbMethod: "round_robin", offlinePage: false });
  });

  it("leaves the fields out of a PATCH that does not name them", () => {
    expect(proxyHostSchema.partial().parse({ websocket: true }).extraUpstreams).toBeUndefined();
  });

  it("rejects bad nodes, weights, methods and more than 15 extra nodes", () => {
    const bad = (extra: object) => proxyHostSchema.safeParse({ ...valid, ...extra }).success;
    expect(bad({ extraUpstreams: [{ host: "a b", port: 80 }] })).toBe(false);
    expect(bad({ extraUpstreams: [{ host: "10.0.0.6", port: 80, weight: 101 }] })).toBe(false);
    expect(bad({ lbMethod: "random" })).toBe(false);
    expect(bad({ extraUpstreams: Array.from({ length: 16 }, (_, i) => ({ host: `10.0.1.${i}`, port: 80 })) })).toBe(false);
    expect(bad({ extraUpstreams: [{ host: "10.0.0.6", port: 80 }] })).toBe(true);
  });
});
