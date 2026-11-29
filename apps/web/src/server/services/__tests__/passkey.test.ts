import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldSetSecureAuthCookies } from "@/lib/auth-origin";
import { consumePasskeyChallenge, getPasskeySite, savePasskeyChallenge } from "../passkey.service";

const state = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  challenges: new Map<string, string>(),
  setCookie: vi.fn((name: string, value: string) => state.cookies.set(name, value)),
  set: vi.fn(async (key: string, value: string) => state.challenges.set(key, value)),
  getdel: vi.fn(async (key: string) => {
    const value = state.challenges.get(key);
    state.challenges.delete(key);
    return value;
  }),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: state.setCookie,
    get: (name: string) => ({ value: state.cookies.get(name) }),
  }),
}));
vi.mock("@/lib/redis", () => ({ redis: { set: state.set, getdel: state.getdel } }));

describe("passkey origin and challenges", () => {
  const hostname = "rproxy.example.test";
  const origin = `https://${hostname}`;

  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:81");
    vi.stubEnv("PASSKEY_ORIGIN", origin);
    vi.clearAllMocks();
    state.cookies.clear();
    state.challenges.clear();
  });
  afterEach(() => vi.unstubAllEnvs());

  function request(host: string, requestOrigin: string) {
    return { method: "POST", headers: new Headers({ host, origin: requestOrigin }) };
  }

  it("accepts only the configured HTTPS host and origin", () => {
    expect(getPasskeySite(request(hostname, origin))).toEqual({
      expectedRPID: hostname,
      expectedOrigin: origin,
    });
    expect(getPasskeySite(request(hostname, `http://${hostname}`))).toBeNull();
    expect(getPasskeySite(request("other.example.test", origin))).toBeNull();
    expect(shouldSetSecureAuthCookies(hostname)).toBe(true);
    expect(shouldSetSecureAuthCookies("localhost:81")).toBe(false);
  });

  it("uses a short-lived secure cookie and consumes each challenge once", async () => {
    const challenge = { value: "example", userId: "user-1", tokenVersion: 2 };
    await savePasskeyChallenge("register", challenge);
    expect(state.setCookie).toHaveBeenCalledWith(
      "__Host-rproxy-passkey-register",
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 300 },
    );
    expect(state.set).toHaveBeenCalledWith(expect.any(String), JSON.stringify(challenge), "EX", 300);
    expect(await consumePasskeyChallenge("login")).toBeNull();
    expect(await consumePasskeyChallenge("register")).toEqual(challenge);
    expect(await consumePasskeyChallenge("register")).toBeNull();
  });
});
