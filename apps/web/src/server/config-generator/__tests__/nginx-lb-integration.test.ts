import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import http from "http";
import { generateNginxConfig, OFFLINE_PAGE_HTML, PAGES_DIR } from "../nginx-config";
import type { ProxyHost } from "@prisma/client";

// `nginx -t` only proves the load-balanced config parses. This runs a real
// nginx against two stub nodes and checks what a visitor actually gets:
// traffic on both nodes, failover when one dies, and the offline page (503)
// once both are gone.

let nginxAvailable = false;
try {
  execFileSync("nginx", ["-v"], { stdio: "ignore" });
  nginxAvailable = true;
} catch {
  nginxAvailable = false;
}

const freePort = () => 20000 + Math.floor(Math.random() * 10000);

function waitForPort(port: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.request({ host: "127.0.0.1", port, path: "/", timeout: 200 }, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => {
        if (Date.now() > deadline) reject(new Error(`Nothing listening on ${port} after ${timeoutMs}ms`));
        else setTimeout(attempt, 50);
      });
      req.end();
    };
    attempt();
  });
}

function get(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/", headers: { Host: "lb-it.invalid" }, agent: false },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += String(c); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function startNode(name: string, port: number): Promise<http.Server> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(name);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

function stopNode(server: http.Server): Promise<void> {
  // Drop nginx's kept-alive connections too, or the node keeps answering.
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

describe.skipIf(!nginxAvailable)("load balancing and offline page: real nginx", () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "rproxy-lb-it-"));
  const nginxPort = freePort();
  const portA = freePort();
  const portB = freePort();
  const pidPath = path.join(workDir, "nginx.pid");

  let nginxProc: ChildProcess | undefined;
  let nodeA: http.Server | undefined;
  let nodeB: http.Server | undefined;

  beforeAll(async () => {
    nodeA = await startNode("node-a", portA);
    nodeB = await startNode("node-b", portB);

    const proxy = {
      id: "lb1", domain: "lb-it.invalid", hostType: "PROXY", forwardScheme: "http",
      forwardHost: "127.0.0.1", forwardPort: portA, forwardWeight: 1,
      extraUpstreams: [{ host: "127.0.0.1", port: portB, weight: 1 }],
      lbMethod: "round_robin", offlinePage: true,
      listenPort: nginxPort, httpsPort: nginxPort + 1, sslEnabled: false, forceHttps: false,
      http2: false, websocket: false, accessLog: false, errorLog: false,
    } as unknown as ProxyHost;

    const pagesDir = path.join(workDir, "pages");
    mkdirSync(pagesDir);
    writeFileSync(path.join(pagesDir, "_rproxy_offline.html"), OFFLINE_PAGE_HTML);

    const jsonLogConf = readFileSync(path.resolve(__dirname, "../../../../../../scripts/nginx/rproxy-json-log.conf"), "utf-8");
    const config = `${jsonLogConf}\n${generateNginxConfig({ proxy, certificate: null })}`
      .replace(/\/var\/log\/nginx\//g, `${workDir}/`)
      .replaceAll(PAGES_DIR, pagesDir);

    const confPath = path.join(workDir, "nginx.conf");
    writeFileSync(confPath, `pid ${pidPath};\nevents {}\nhttp {\naccess_log ${workDir}/default-access.log;\nerror_log ${workDir}/default-error.log;\n${config}\n}\n`);
    execFileSync("nginx", ["-t", "-c", confPath], { stdio: "pipe" });

    nginxProc = spawn("nginx", ["-c", confPath, "-g", "daemon off;"], { stdio: "pipe" });
    await waitForPort(nginxPort);
  }, 15000);

  afterAll(async () => {
    if (nginxProc && !nginxProc.killed) {
      nginxProc.kill("SIGTERM");
    } else if (existsSync(pidPath)) {
      try { execFileSync("kill", [readFileSync(pidPath, "utf-8").trim()]); } catch { /* already gone */ }
    }
    for (const node of [nodeA, nodeB]) if (node?.listening) await stopNode(node);
    rmSync(workDir, { recursive: true, force: true });
  });

  it("spreads requests over both nodes", async () => {
    const bodies = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const res = await get(nginxPort);
      expect(res.status).toBe(200);
      bodies.add(res.body);
    }
    expect([...bodies].sort()).toEqual(["node-a", "node-b"]);
  });

  it("sends every request to the surviving node when one goes down", async () => {
    await stopNode(nodeA!);
    for (let i = 0; i < 6; i++) {
      expect(await get(nginxPort)).toEqual({ status: 200, body: "node-b" });
    }
  });

  it("shows the offline page with 503 when every node is down", async () => {
    await stopNode(nodeB!);
    const res = await get(nginxPort);
    expect(res.status).toBe(503);
    expect(res.body).toContain("This service is temporarily unavailable");
  });

  it("goes back to the node once it returns", async () => {
    nodeB = await startNode("node-b", portB);
    // Each node is skipped for fail_timeout (15s) after a failure. nginx
    // counts in whole seconds and still skips at exactly 15, so wait 17.
    await new Promise((r) => setTimeout(r, 17000));
    expect(await get(nginxPort)).toEqual({ status: 200, body: "node-b" });
  }, 25000);
});
