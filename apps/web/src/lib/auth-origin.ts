export function getPasskeyOrigin(): URL | null {
  const configured = process.env.PASSKEY_ORIGIN ?? process.env.NEXTAUTH_URL;
  if (!configured || !URL.canParse(configured)) return null;
  const site = new URL(configured);
  return site.protocol === "https:" ? site : null;
}

export function shouldSetSecureAuthCookies(host: string | null): boolean {
  return Boolean(process.env.NEXTAUTH_URL?.startsWith("https://") || (host && getPasskeyOrigin()?.host === host));
}
