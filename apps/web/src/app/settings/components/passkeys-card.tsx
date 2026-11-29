"use client";

import { useEffect, useState } from "react";
import { browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/use-toast";
import { passkeyRequest } from "@/lib/passkey-client";

const PATH = "/api/auth/passkeys";
type Passkey = { id: string; name: string; createdAt: string; lastUsedAt: string | null };

export function PasskeysCard() {
  const { toast } = useToast();
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [available, setAvailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh(signal?: AbortSignal) {
    const res = await fetch(PATH, { cache: "no-store", signal });
    if (!res.ok) throw new Error("Could not load passkeys.");
    const { data } = await res.json() as { data: { available: boolean; passkeys: Passkey[] } };
    if (signal?.aborted) return;
    setKeys(data.passkeys);
    setAvailable(data.available && browserSupportsWebAuthn());
    setLoaded(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort();
  }, []);

  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const optionsJSON = await passkeyRequest<PublicKeyCredentialCreationOptionsJSON>(PATH, "POST", {
        action: "options", password,
      });
      setPassword("");
      const response = await startRegistration({ optionsJSON });
      await passkeyRequest(PATH, "POST", { action: "verify", name, response });
      setName("");
      await refresh();
      toast({ title: "Passkey added" });
    } catch (error) {
      toast({ title: "Could not add passkey", description: (error as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  async function remove(key: Passkey) {
    if (busy || !window.confirm(`Remove the passkey “${key.name}” from rproxy?`)) return;
    setBusy(true);
    try {
      await passkeyRequest(PATH, "DELETE", { id: key.id });
      setKeys((current) => current.filter(({ id }) => id !== key.id));
      toast({ title: "Passkey removed" });
    } catch (error) {
      toast({ title: "Could not remove passkey", description: (error as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Passkeys</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {loadError && <p role="alert">Could not load passkeys.</p>}
        {loaded && keys.length === 0 && <p className="text-sm text-muted-foreground">No passkeys registered.</p>}
        {keys.map((key) => (
          <div key={key.id} className="flex items-center justify-between gap-4">
            <div>
              <p className="break-all font-medium">{key.name}</p>
              <p className="text-sm text-muted-foreground">
                {key.lastUsedAt ? `Last used ${new Date(key.lastUsedAt).toLocaleDateString()}`
                  : `Added ${new Date(key.createdAt).toLocaleDateString()}`}
              </p>
            </div>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void remove(key)}>Remove</Button>
          </div>
        ))}
        {loaded && !available && (
          <p className="text-sm text-muted-foreground">
            To add a passkey, open the configured HTTPS dashboard address in a browser that supports passkeys.
          </p>
        )}
        {available && (
          <form className="space-y-3" onSubmit={add}>
            <div className="space-y-2">
              <Label htmlFor="passkey-name">Passkey name</Label>
              <Input id="passkey-name" placeholder="Apple Passwords or 1Password" value={name}
                onChange={(event) => setName(event.target.value)} maxLength={80} required disabled={busy} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="passkey-password">Current password</Label>
              <Input id="passkey-password" type="password" autoComplete="current-password" value={password}
                onChange={(event) => setPassword(event.target.value)} maxLength={256} required disabled={busy} />
            </div>
            <Button disabled={busy || !name.trim() || !password}>Add a passkey</Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
