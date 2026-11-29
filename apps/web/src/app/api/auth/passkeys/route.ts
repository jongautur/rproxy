import bcrypt from "bcryptjs";
import { generateRegistrationOptions, verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { badRequest, forbidden, notFound, ok, serverError, tooManyRequests, unauthorized } from "@/lib/api-response";
import { getSessionOrRefresh } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { consumePasskeyChallenge, getPasskeySite, savePasskeyChallenge } from "@/server/services/passkey.service";

export async function GET(req: Request) {
  const session = await getSessionOrRefresh();
  if (!session) return unauthorized();

  return ok({
    available: Boolean(getPasskeySite(req)),
    passkeys: await prisma.passkey.findMany({
      where: { userId: session.id },
      select: { id: true, name: true, createdAt: true, lastUsedAt: true },
      orderBy: { createdAt: "desc" },
    }),
  });
}

export async function POST(req: Request) {
  const site = getPasskeySite(req);
  if (!site) return forbidden("Open rproxy at its configured HTTPS dashboard address to add a passkey.");
  const session = await getSessionOrRefresh();
  if (!session) return unauthorized();

  try {
    const user = await prisma.user.findUnique({ where: { id: session.id } });
    if (!user || user.mustChangePassword) return forbidden("Set your account password before adding a passkey.");

    const body = await req.json().catch(() => null) as {
      action?: string; password?: string; name?: string; response?: RegistrationResponseJSON;
    } | null;
    if (body?.action === "options") {
      if (typeof body.password !== "string" || !body.password || body.password.length > 256) {
        return badRequest("Enter your current password.");
      }
      const limit = checkRateLimit(`passkey:enroll:${user.id}`, 8, 5 * 60_000);
      if (!limit.allowed) return tooManyRequests("Too many enrollment attempts.", limit.retryAfterSeconds);
      if (!await bcrypt.compare(body.password, user.passwordHash)) return unauthorized("Incorrect password.");

      const existing = await prisma.passkey.findMany({ where: { userId: user.id }, select: { id: true } });
      const options = await generateRegistrationOptions({
        rpName: "rproxy",
        rpID: site.expectedRPID,
        userID: new TextEncoder().encode(user.id),
        userName: user.username,
        attestationType: "none",
        excludeCredentials: existing,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      await savePasskeyChallenge("register", {
        value: options.challenge, userId: user.id, tokenVersion: user.tokenVersion,
      });
      return ok(options);
    }

    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (body?.action !== "verify" || !name || name.length > 80 || !body.response) {
      return badRequest("A passkey name and registration response are required.");
    }

    const challenge = await consumePasskeyChallenge("register");
    if (!challenge || challenge.userId !== user.id || challenge.tokenVersion !== user.tokenVersion) {
      return unauthorized("Enrollment expired. Try again.");
    }

    const result = await verifyRegistrationResponse({
      ...site,
      response: body.response,
      expectedChallenge: challenge.value,
      requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) return badRequest("Passkey registration could not be verified.");

    const credential = result.registrationInfo.credential;
    await prisma.$transaction(async (db) => {
      await db.passkey.create({
        data: {
          id: credential.id, name,
          publicKey: Buffer.from(credential.publicKey), counter: BigInt(credential.counter),
          user: { connect: { id: user.id, tokenVersion: user.tokenVersion, mustChangePassword: false } },
        },
      });
      await db.auditLog.create({
        data: { userId: user.id, action: "CREATE", entity: "Passkey", entityId: credential.id },
      });
    });
    return ok({}, 201);
  } catch (error) {
    console.error("[passkey enrollment]", error);
    return serverError("Passkey enrollment is temporarily unavailable.");
  }
}

export async function DELETE(req: Request) {
  const session = await getSessionOrRefresh();
  if (!session) return unauthorized();
  const body = await req.json().catch(() => null) as { id?: string } | null;
  const id = body?.id;
  if (typeof id !== "string" || !id || id.length > 2048) return badRequest("Invalid passkey.");

  const removed = await prisma.$transaction(async (db) => {
    const { count } = await db.passkey.deleteMany({ where: { id, userId: session.id } });
    if (!count) return false;
    await db.auditLog.create({
      data: { userId: session.id, action: "DELETE", entity: "Passkey", entityId: id },
    });
    return true;
  });
  return removed ? ok({}) : notFound("Passkey not found.");
}
