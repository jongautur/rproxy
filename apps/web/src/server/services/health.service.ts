import { prisma } from "@/lib/prisma";
import { fireNotification } from "@/server/services/notification.service";
import type { ProxyHost } from "@prisma/client";
import http from "http";
import https from "https";
import net from "net";

export interface ProbeResult {
  status: "UP" | "DOWN";
  statusCode?: number;
  responseTime?: number;
  error?: string;
}

// Uses the raw http/https modules (not fetch) because fetch's Fetch-spec
// implementation treats "Host" as a forbidden header and silently drops it -
// we need the real Host header set so name-based virtual hosts on the
// backend route to the right site instead of whatever vhost is default.
function probeHttp(mod: typeof http | typeof https, host: string, port: number, start: number, domain: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const req = mod.request(
      { hostname: host, port, path: "/", method: "HEAD", timeout: 5000, headers: { Host: domain }, ...(mod === https ? { rejectUnauthorized: false } : {}) },
      (res) => {
        const responseTime = Date.now() - start;
        const statusCode = res.statusCode ?? 0;
        // A 5xx means the backend itself is failing, even though it's reachable
        resolve({ status: statusCode > 0 && statusCode < 500 ? "UP" : "DOWN", statusCode, responseTime });
        res.resume();
      }
    );
    req.on("timeout", () => { req.destroy(); resolve({ status: "DOWN", responseTime: Date.now() - start, error: "Timeout after 5s" }); });
    req.on("error", (e) => { resolve({ status: "DOWN", responseTime: Date.now() - start, error: e.message }); });
    req.end();
  });
}

function probeTcp(host: string, port: number, start: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(5000);
    socket.connect(port, host, () => { socket.destroy(); resolve({ status: "UP", responseTime: Date.now() - start }); });
    socket.on("timeout", () => { socket.destroy(); resolve({ status: "DOWN", responseTime: Date.now() - start, error: "Timeout after 5s" }); });
    socket.on("error", (e) => { resolve({ status: "DOWN", responseTime: Date.now() - start, error: e.message }); });
  });
}

export async function probeProxy(proxy: ProxyHost): Promise<ProbeResult> {
  const scheme = (proxy.forwardScheme ?? "http") as string;
  const start = Date.now();

  // Static sites are served by local nginx, rather than an upstream.
  if (proxy.hostType === "STATIC") {
    const cert = proxy.sslEnabled && proxy.certificateId
      ? await prisma.certificate.findUnique({ where: { id: proxy.certificateId } }) : null;
    const tls = !!(cert?.certPath && cert?.keyPath);
    return probeHttp(tls ? https : http, "127.0.0.1", tls ? proxy.httpsPort : proxy.listenPort, start, proxy.domain);
  }

  const probeNode = (host: string, port: number): Promise<ProbeResult> => {
    const nodeStart = Date.now();
    // gRPC: TCP connectivity check (no HTTP semantics)
    if (scheme === "grpc" || scheme === "grpcs") return probeTcp(host, port, nodeStart);
    // HTTPS: rejectUnauthorized disabled so self-signed backend certs don't count as DOWN
    if (scheme === "https") return probeHttp(https, host, port, nodeStart, proxy.domain);
    return probeHttp(http, host, port, nodeStart, proxy.domain);
  };

  const extra = Array.isArray(proxy.extraUpstreams)
    ? (proxy.extraUpstreams as { host?: unknown; port?: unknown }[])
        .filter((n): n is { host: string; port: number } => typeof n?.host === "string" && typeof n?.port === "number")
    : [];
  if (extra.length === 0) return probeNode(proxy.forwardHost, proxy.forwardPort);

  // Load-balanced: the site is UP while any node answers. Nodes that are
  // down are named in `error`, so a lost node still shows up in the UI.
  const nodes = [{ host: proxy.forwardHost, port: proxy.forwardPort }, ...extra];
  const results = await Promise.all(nodes.map((n) => probeNode(n.host, n.port)));
  const up = results.filter((r) => r.status === "UP");
  const down = nodes
    .map((n, i) => ({ n, r: results[i]! }))
    .filter(({ r }) => r.status === "DOWN")
    .map(({ n, r }) => `${n.host}:${n.port} (${r.error ?? `HTTP ${r.statusCode}`})`);
  if (up.length === 0) {
    return { status: "DOWN", responseTime: Date.now() - start, error: `All nodes down: ${down.join(", ")}` };
  }
  return {
    status: "UP",
    statusCode: up[0]!.statusCode,
    responseTime: Math.round(up.reduce((sum, r) => sum + (r.responseTime ?? 0), 0) / up.length),
    ...(down.length > 0 && { error: `${down.length} of ${nodes.length} nodes down: ${down.join(", ")}` }),
  };
}

// Keeps at most 50 rows per host. A single windowed DELETE across the whole
// table costs one round-trip regardless of host count — the old approach
// (findMany + deleteMany per host) was 2N queries per sweep and was a
// meaningful chunk of the DB contention described below.
async function pruneOldHealthChecks(): Promise<void> {
  await prisma.$executeRaw`
    DELETE FROM health_checks
    WHERE id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY proxy_host_id ORDER BY checked_at DESC) AS rn
        FROM health_checks
      ) ranked
      WHERE rn > 50
    )
  `;
}

function fireTransitionNotification(domain: string, result: ProbeResult): void {
  if (result.status === "DOWN") {
    void fireNotification({
      type: "host_down",
      title: `${domain} is DOWN`,
      body: `Proxy host ${domain} is no longer reachable.${result.error ? "\nError: " + result.error : ""}`,
      hostName: domain,
      status: 0,
    });
  } else {
    void fireNotification({
      type: "host_up",
      title: `${domain} recovered`,
      body: `Proxy host ${domain} is back online.${result.responseTime ? " Response time: " + result.responseTime + "ms" : ""}`,
      hostName: domain,
      status: 1,
    });
  }
}

// Used by the manual "probe" button (single host) — POST /api/proxies/[id]/health.
export async function recordHealthCheck(proxyId: string, result: ProbeResult): Promise<void> {
  const previous = await prisma.healthCheck.findFirst({
    where: { proxyHostId: proxyId },
    orderBy: { checkedAt: "desc" },
    select: { status: true },
  });

  await prisma.healthCheck.create({
    data: {
      proxyHostId: proxyId,
      status: result.status,
      statusCode: result.statusCode,
      responseTime: result.responseTime,
      error: result.error ?? null,
    },
  });

  if (previous && previous.status !== result.status) {
    const proxy = await prisma.proxyHost.findUnique({ where: { id: proxyId }, select: { domain: true } });
    fireTransitionNotification(proxy?.domain ?? proxyId, result);
  }

  await pruneOldHealthChecks();
}

// Probes every enabled proxy host concurrently and persists all results in a
// small, fixed number of queries regardless of host count — used by both the
// dashboard's "refresh on page load" batch call and the background cron
// sweep. Previously each host was a fully separate HTTP request back into
// this app (POST /api/proxies/[id]/health), each paying its own session
// re-validation query, proxy lookup, previous-status lookup, insert, and
// prune (findMany+deleteMany) — under concurrency those N-in-parallel DB
// round trips queued against Prisma's connection pool, which is why probing
// "all hosts at once" measured ~50ms per host versus ~2-5ms one at a time.
// The fix isn't to reduce parallelism on the network probes (those are fine
// concurrent) — it's to stop doing per-host DB work N times over.
export async function runHealthSweep(): Promise<Record<string, ProbeResult>> {
  const hosts = await prisma.proxyHost.findMany({ where: { enabled: true } });
  if (hosts.length === 0) return {};

  const previousByHost = await getLatestHealthChecks();

  const results = await Promise.all(
    hosts.map(async (host) => ({ host, result: await probeProxy(host) }))
  );

  await prisma.healthCheck.createMany({
    data: results.map(({ host, result }) => ({
      proxyHostId: host.id,
      status: result.status,
      statusCode: result.statusCode,
      responseTime: result.responseTime,
      error: result.error ?? null,
    })),
  });

  for (const { host, result } of results) {
    const previousStatus = previousByHost[host.id]?.status;
    if (previousStatus && previousStatus !== result.status) {
      fireTransitionNotification(host.domain, result);
    }
  }

  await pruneOldHealthChecks();

  return Object.fromEntries(results.map(({ host, result }) => [host.id, result]));
}

export async function getLatestHealthChecks(): Promise<
  Record<string, { status: string; responseTime?: number | null; checkedAt: Date }>
> {
  const results = await prisma.$queryRaw<
    { proxy_host_id: string; status: string; response_time: number | null; checked_at: Date }[]
  >`
    SELECT DISTINCT ON (proxy_host_id)
      proxy_host_id, status, response_time, checked_at
    FROM health_checks
    ORDER BY proxy_host_id, checked_at DESC
  `;
  return Object.fromEntries(
    results.map((r) => [r.proxy_host_id, { status: r.status, responseTime: r.response_time, checkedAt: r.checked_at }])
  );
}
