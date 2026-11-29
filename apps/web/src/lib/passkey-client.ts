export async function passkeyRequest<T>(path: string, method: string, body: object, signal?: AbortSignal) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const result = await res.json() as { data: T; error?: string };
  if (!res.ok) throw new Error(result.error ?? "Passkey request failed.");
  return result.data;
}
