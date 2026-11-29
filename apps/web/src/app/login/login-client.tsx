"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  WebAuthnAbortService,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useToast } from "@/components/ui/use-toast";

import { passkeyRequest } from "@/lib/passkey-client";

const PASSKEY_PATH = "/api/auth/passkey";

export function LoginClient({ passkeysEnabled }: { passkeysEnabled: boolean }) {
  const router = useRouter();
  const { toast } = useToast();

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);

  const [supportsPasskeys, setSupportsPasskeys] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const passkeyAttempt = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const passkeyOpen = useRef(false);

  const cancelPasskey = useCallback(() => {
    passkeyAttempt.current?.abort();
    WebAuthnAbortService.cancelCeremony();
  }, []);

  const signInWithPasskey = useCallback(async (autofill: boolean) => {
    if (submitting.current || passkeyOpen.current) return;
    cancelPasskey();
    const controller = new AbortController();
    passkeyAttempt.current = controller;
    if (!autofill) {
      passkeyOpen.current = true;
      setPasskeyBusy(true);
    }

    try {
      const optionsJSON = await passkeyRequest<PublicKeyCredentialRequestOptionsJSON>(
        PASSKEY_PATH, "POST", { action: "options", autofill }, controller.signal,
      );
      if (controller.signal.aborted) return;
      const response = await startAuthentication({ optionsJSON, useBrowserAutofill: autofill });
      if (controller.signal.aborted || submitting.current) return;
      submitting.current = true;
      setPasskeyBusy(true);
      await passkeyRequest(PASSKEY_PATH, "POST", { action: "verify", response, autofill }, controller.signal);
      router.push("/dashboard");
      router.refresh();
    } catch (error) {
      if (!controller.signal.aborted && (!autofill || submitting.current)) {
        toast({ title: "Passkey sign-in failed", description: (error as Error).message, variant: "destructive" });
      }
    } finally {
      if (passkeyAttempt.current === controller && !controller.signal.aborted) {
        submitting.current = false;
        passkeyOpen.current = false;
        setPasskeyBusy(false);
      }
    }
  }, [cancelPasskey, router, toast]);

  useEffect(() => {
    const supported = passkeysEnabled && browserSupportsWebAuthn();
    setSupportsPasskeys(supported);
    if (!supported) return;
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    void browserSupportsWebAuthnAutofill().then((autofill) => {
      if (!autofill || !active) return;
      void signInWithPasskey(true);
      timer = setInterval(() => void signInWithPasskey(true), 230_000);
    }).catch(() => {});
    return () => {
      active = false;
      clearInterval(timer);
      cancelPasskey();
    };
  }, [cancelPasskey, passkeysEnabled, signInWithPasskey]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current || passkeyOpen.current) return;

    submitting.current = true;
    cancelPasskey();
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

      const data = await res.json() as { success: boolean; error?: string; mfaRequired?: boolean };

      if (!res.ok) {
        toast({
          variant: "destructive",
          title: "Login failed",
          description: data.error ?? "Invalid credentials",
        });
        return;
      }

      if (data.mfaRequired) {
        router.push("/mfa");
        return;
      }

      router.push("/dashboard");
      router.refresh();
    } catch {
      toast({
        variant: "destructive",
        title: "Error",
        description: "Network error — please try again",
      });
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-md animate-fade-in">
        {/* Logo */}
        <div className="flex flex-col items-center mb-8">
          <Image
            src="/logo.png"
            alt="rproxy logo"
            width={80}
            height={80}
            className="rounded-2xl mb-4"
            priority
          />
          <h1 className="text-2xl font-bold text-foreground">rproxy</h1>
          <p className="text-sm text-muted-foreground mt-1">Reverse Proxy Manager</p>
        </div>

        <Card className="border-border/50 shadow-2xl">
          <CardHeader className="pb-4">
            <h2 className="text-lg font-semibold text-center">Sign in to continue</h2>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="username">Username or email</Label>
                <Input
                  id="username"
                  type="text"
                  autoComplete={passkeysEnabled ? "username webauthn" : "username"}
                  name="username"
                  placeholder="admin"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={loading}
                  required
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="password">Password</Label>
                <div className="relative">
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={loading}
                    required
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    tabIndex={-1}
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <Button
                type="submit"
                className="w-full"
                disabled={loading || passkeyBusy || !username || !password}
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Signing in...
                  </>
                ) : (
                  "Sign in"
                )}
              </Button>
            </form>
            {supportsPasskeys && (
              <Button type="button" variant="outline" className="mt-3 w-full"
                disabled={loading || passkeyBusy} onClick={() => void signInWithPasskey(false)}>
                {passkeyBusy ? "Waiting for passkey…" : "Sign in with a passkey"}
              </Button>
            )}
          </CardContent>
        </Card>

        <p className="text-center text-xs text-muted-foreground mt-6">
          rproxy — Native Linux Edition
        </p>
      </div>
    </div>
  );
}
