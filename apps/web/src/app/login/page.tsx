import { headers } from "next/headers";
import { getPasskeySite } from "@/server/services/passkey.service";
import { LoginClient } from "./login-client";

export default async function LoginPage() {
  const request = { headers: await headers(), method: "GET" };
  return <LoginClient passkeysEnabled={Boolean(getPasskeySite(request))} />;
}
