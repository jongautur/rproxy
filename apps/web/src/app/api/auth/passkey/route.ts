import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { badRequest, forbidden, ok, serverError, tooManyRequests, unauthorized } from "@/lib/api-response";
import { setAuthCookies } from "@/lib/cookies";
import { signAccessToken, signRefreshToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { consumePasskeyChallenge, getPasskeySite, savePasskeyChallenge } from "@/server/services/passkey.service";

export async function POST(req: Request) {
  const site = getPasskeySite(req);
  if (!site) return forbidden("Passkeys require the configured HTTPS dashboard address.");

  const ip = getClientIp(req);
  const limit = checkRateLimit(`passkey:ip:${ip}`, 40, 5 * 60_000);
  if (!limit.allowed) return tooManyRequests("Too many passkey requests.", limit.retryAfterSeconds);

  try {
    const body = await req.json().catch(() => null) as {
      action?: string; autofill?: boolean; response?: AuthenticationResponseJSON;
    } | null;
    const flow = body?.autofill === true ? "autofill" : "login";
    if (body?.action === "options") {
      const options = await generateAuthenticationOptions({
        rpID: site.expectedRPID,
        userVerification: "required",
        timeout: 240_000,
      });
      await savePasskeyChallenge(flow, { value: options.challenge });
      return ok(options);
    }

    const response = body?.response;
    if (body?.action !== "verify" || typeof response?.id !== "string" || response.id.length > 2048) {
      return badRequest("Invalid passkey response.");
    }

    const challenge = await consumePasskeyChallenge(flow);
    if (!challenge) return unauthorized("Passkey request expired. Try again.");

    const passkey = await prisma.passkey.findUnique({
      where: { id: response.id },
      include: { user: { select: { id: true, username: true, role: true, tokenVersion: true, mustChangePassword: true } } },
    });
    if (!passkey || response.response?.userHandle !== Buffer.from(passkey.userId).toString("base64url")) {
      return unauthorized("Passkey sign-in failed.");
    }

    const result = await verifyAuthenticationResponse({
      ...site,
      response,
      expectedChallenge: challenge.value,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.counter),
      },
    }).catch(() => null);
    if (!result?.verified) return unauthorized("Passkey sign-in failed.");

    const user = passkey.user;
    const updated = await prisma.$transaction(async (db) => {
      const { count } = await db.passkey.updateMany({
        where: { id: passkey.id, counter: passkey.counter, user: { tokenVersion: user.tokenVersion } },
        data: { counter: BigInt(result.authenticationInfo.newCounter), lastUsedAt: new Date() },
      });
      if (!count) return false;
      await db.auditLog.create({
        data: { userId: user.id, action: "LOGIN", entity: "User", entityId: user.id, ipAddress: ip,
          details: JSON.stringify({ method: "passkey" }) },
      });
      return true;
    });
    if (!updated) return unauthorized("Passkey sign-in failed. Try again.");

    const claims = {
      sub: user.id, username: user.username, role: user.role,
      tokenVersion: user.tokenVersion, mustChangePassword: user.mustChangePassword,
    };
    const [accessToken, refreshToken] = await Promise.all([signAccessToken(claims), signRefreshToken(claims)]);
    await setAuthCookies({ accessToken, refreshToken });
    return ok({});
  } catch (error) {
    console.error("[passkey login]", error);
    return serverError("Passkey sign-in is temporarily unavailable.");
  }
}
