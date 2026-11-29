import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { getPasskeyOrigin } from "@/lib/auth-origin";
import { redis } from "@/lib/redis";

const CHALLENGE_TTL = 300;
type Flow = "register" | "autofill" | "login";
type Challenge = { value: string; userId?: string; tokenVersion?: number };

export function getPasskeySite(req: Pick<Request, "headers" | "method">) {
  const site = getPasskeyOrigin();
  if (!site || req.headers.get("host") !== site.host) return null;
  if (req.method !== "GET" && req.headers.get("origin") !== site.origin) return null;
  return { expectedOrigin: site.origin, expectedRPID: site.hostname };
}

export async function savePasskeyChallenge(flow: Flow, challenge: Challenge) {
  const token = randomBytes(32).toString("base64url");
  await redis.set(`passkeys:${flow}:${token}`, JSON.stringify(challenge), "EX", CHALLENGE_TTL);
  (await cookies()).set(`__Host-rproxy-passkey-${flow}`, token, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/",
    maxAge: CHALLENGE_TTL,
  });
}

export async function consumePasskeyChallenge(flow: Flow): Promise<Challenge | null> {
  const token = (await cookies()).get(`__Host-rproxy-passkey-${flow}`)?.value;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;

  const value = await redis.getdel(`passkeys:${flow}:${token}`);
  return value ? JSON.parse(value) as Challenge : null;
}
