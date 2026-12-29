"use client";

import { useState, useEffect, type ReactNode } from "react";
import { Loader2, CheckCircle2, XCircle, ChevronDown, ChevronUp, PlusCircle, X } from "lucide-react";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/components/ui/use-toast";
import { cn, daysUntil } from "@/lib/utils";
import type { ProxyHostWithCert } from "@/types/proxy";
import type { AccessListWithRelations } from "@/types/access-list";
import { IssueCertDialog } from "@/app/certificates/components/issue-cert-dialog";
import {
  LOCATION_DIRECTIVE_PRESETS, SERVER_DIRECTIVE_PRESETS,
  parseDirectiveBlob, serializeDirectiveRows,
  type DirectivePreset, type DirectiveRow,
} from "@/lib/directive-presets";

interface CertOption { id: string; domain: string; expiresAt: string | null; }

function DirectiveEasySection({
  title, description, presets, rows, leftover, onChange,
}: {
  title: string;
  description: ReactNode;
  presets: DirectivePreset[];
  rows: DirectiveRow[];
  leftover: string[];
  onChange: (rows: DirectiveRow[]) => void;
}) {
  function updateRow(id: string, patch: Partial<DirectiveRow>) {
    onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }
  function removeRow(id: string) {
    onChange(rows.filter((r) => r.id !== id));
  }
  function addRow() {
    onChange([
      ...rows,
      { id: `row-${Date.now()}-${Math.random().toString(36).slice(2)}`, directive: presets[0]?.value ?? "", value: "" },
    ]);
  }

  return (
    <div className="space-y-2">
      <Label>{title}</Label>
      <p className="text-xs text-muted-foreground">{description}</p>
      <div className="space-y-2">
        {rows.map((row) => {
          const preset = presets.find((p) => p.value === row.directive);
          return (
            <div key={row.id} className="space-y-1">
              <div className="flex gap-2 items-center">
                <Select value={row.directive} onValueChange={(v) => updateRow(row.id, { directive: v })}>
                  <SelectTrigger className="w-52 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {presets.map((p) => (
                      <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  value={row.value}
                  onChange={(e) => updateRow(row.id, { value: e.target.value })}
                  placeholder={preset?.placeholder}
                  className="flex-1"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                  onClick={() => removeRow(row.id)}
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
              {preset && <p className="text-xs text-muted-foreground pl-1">{preset.hint}</p>}
            </div>
          );
        })}
      </div>
      <Button type="button" variant="outline" size="sm" className="gap-1" onClick={addRow}>
        <PlusCircle className="w-3.5 h-3.5" /> Add Directive
      </Button>
      {leftover.length > 0 && (
        <div className="rounded-md border border-border/50 bg-muted/30 p-2 text-xs text-muted-foreground">
          {leftover.length} line{leftover.length !== 1 ? "s" : ""} not representable in Easy mode — preserved as-is. Switch to Advanced to edit.
        </div>
      )}
    </div>
  );
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  proxy: ProxyHostWithCert | null;
  onSaved: () => void;
}

interface NodeRow { key: number; host: string; port: string; weight: string; }
type LbMethod = "round_robin" | "least_conn" | "ip_hash";
let nodeKey = 0;

interface FormState {
  hostType: "PROXY" | "STATIC";
  spaFallback: boolean;
  domain: string;
  forwardScheme: "http" | "https" | "grpc" | "grpcs";
  forwardHost: string;
  forwardPort: string;
  backupHost: string;
  backupPort: string;
  extraNodes: NodeRow[];
  forwardWeight: string;
  lbMethod: LbMethod;
  offlinePage: boolean;
  listenPort: string;
  httpsPort: string;
  sslEnabled: boolean;
  forceHttps: boolean;
  http2: boolean;
  websocket: boolean;
  accessLog: boolean;
  errorLog: boolean;
  customLocations: string;
  customServer: string;
  certificateId: string;
  accessListId: string | null;
}

const DEFAULT: FormState = {
  hostType: "PROXY",
  spaFallback: false,
  domain: "",
  forwardScheme: "http",
  forwardHost: "",
  forwardPort: "80",
  backupHost: "",
  backupPort: "",
  extraNodes: [],
  forwardWeight: "1",
  lbMethod: "round_robin",
  offlinePage: false,
  listenPort: "80",
  httpsPort: "443",
  sslEnabled: false,
  forceHttps: false,
  http2: false,
  websocket: false,
  accessLog: false,
  errorLog: true,
  customLocations: "",
  customServer: "",
  certificateId: "",
  accessListId: null,
};

interface NginxTestResult {
  success: boolean;
  output: string;
}

export function ProxyFormDialog({ open, onOpenChange, proxy, onSaved }: Props) {
  const { toast } = useToast();
  const isEdit = !!proxy;

  const [form, setForm] = useState<FormState>(DEFAULT);
  const [portMode, setPortMode] = useState<"80" | "443" | "custom">("80");
  const [siteFiles, setSiteFiles] = useState<File[]>([]);
  const [savedHostId, setSavedHostId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<NginxTestResult | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [locRows, setLocRows] = useState<DirectiveRow[]>([]);
  const [locLeftover, setLocLeftover] = useState<string[]>([]);
  const [srvRows, setSrvRows] = useState<DirectiveRow[]>([]);
  const [srvLeftover, setSrvLeftover] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [certs, setCerts] = useState<CertOption[]>([]);
  const [accessLists, setAccessLists] = useState<Pick<AccessListWithRelations, "id" | "name" | "authEnabled" | "ipRules">[]>([]);
  const [showIssueCert, setShowIssueCert] = useState(false);
  const [cloudflareAutoDns, setCloudflareAutoDns] = useState(false);
  const [cfRecordId, setCfRecordId] = useState<string | null>(null);
  const [cfProxied, setCfProxied] = useState(false);
  const [cfSaving, setCfSaving] = useState(false);

  async function handleCertIssued() {
    setShowIssueCert(false);
    // Re-fetch certs and auto-select the one matching this proxy's domain
    try {
      const r = await fetch("/api/certificates?perPage=100");
      const j = await r.json() as { success: boolean; data: { items: CertOption[] } };
      if (j.success) {
        setCerts(j.data.items);
        const d = form.domain.trim().toLowerCase();
        const match = j.data.items.find((cert) =>
          cert.domain === d ||
          cert.domain === `*.${d.split(".").slice(1).join(".")}`
        );
        if (match) set("certificateId", match.id);
      }
    } catch { /* ignore */ }
  }

  function syncEasyFromRaw(customLocations: string, customServer: string) {
    const loc = parseDirectiveBlob(customLocations, LOCATION_DIRECTIVE_PRESETS);
    setLocRows(loc.rows);
    setLocLeftover(loc.leftover);
    const srv = parseDirectiveBlob(customServer, SERVER_DIRECTIVE_PRESETS);
    setSrvRows(srv.rows);
    setSrvLeftover(srv.leftover);
  }

  function populateFromProxy(p: ProxyHostWithCert) {
    const fp = String(p.forwardPort);
    syncEasyFromRaw(p.customLocations ?? "", p.customServer ?? "");
    setForm({
      domain: p.domain,
      hostType: p.hostType === "STATIC" ? "STATIC" : "PROXY",
      spaFallback: p.spaFallback ?? false,
      forwardScheme: (p.forwardScheme ?? "http") as "http" | "https" | "grpc" | "grpcs",
      forwardHost: p.forwardHost,
      forwardPort: fp,
      backupHost: p.backupHost ?? "",
      backupPort: p.backupPort != null ? String(p.backupPort) : "",
      extraNodes: (Array.isArray(p.extraUpstreams) ? p.extraUpstreams as { host: string; port: number; weight?: number }[] : [])
        .map((n) => ({ key: ++nodeKey, host: n.host, port: String(n.port), weight: String(n.weight ?? 1) })),
      forwardWeight: String(p.forwardWeight ?? 1),
      lbMethod: (p.lbMethod ?? "round_robin") as LbMethod,
      offlinePage: p.offlinePage ?? false,
      listenPort: String(p.listenPort),
      httpsPort: String(p.httpsPort),
      sslEnabled: p.sslEnabled,
      forceHttps: p.forceHttps,
      http2: p.http2,
      websocket: p.websocket,
      accessLog: p.accessLog,
      errorLog: p.errorLog,
      customLocations: p.customLocations ?? "",
      customServer: p.customServer ?? "",
      certificateId: p.certificateId ?? "",
      accessListId: (p as { accessListId?: string | null }).accessListId ?? null,
    });
    setPortMode(fp === "80" ? "80" : fp === "443" ? "443" : "custom");
    setCfRecordId(p.cloudflareRecordId ?? null);
    setCfProxied(p.cloudflareProxied ?? false);
  }

  useEffect(() => {
    if (open) {
      setSiteFiles([]);
      setSavedHostId(null);
      if (proxy) {
        // The row handed in by the table can be stale (e.g. attached from
        // a background tab, or the list hasn't refetched since another
        // dialog changed this record) — since this form always submits
        // every field, saving on stale data would silently overwrite
        // whatever changed elsewhere (like an access list attachment) back
        // to the old value. Render the passed-in row immediately for a
        // snappy open, then reconcile against the current DB record.
        populateFromProxy(proxy);
        fetch(`/api/proxies/${proxy.id}`)
          .then((r) => r.json() as Promise<{ success: boolean; data: ProxyHostWithCert }>)
          .then((j) => { if (j.success) populateFromProxy(j.data); })
          .catch(() => {});
      } else {
        setForm(DEFAULT);
        setPortMode("80");
        syncEasyFromRaw("", "");
        setCfRecordId(null);
        setCfProxied(false);
      }
      setTestResult(null);
      setErrors({});
      setShowAdvanced(false);

      // Load active certificates for the selector
      fetch("/api/certificates?perPage=100")
        .then((r) => r.json() as Promise<{ success: boolean; data: { items: CertOption[] } }>)
        .then((j) => { if (j.success) setCerts(j.data.items); })
        .catch(() => {});

      // Load access lists for the selector
      fetch("/api/access-lists")
        .then((r) => r.json() as Promise<{ success: boolean; data: { lists: Array<{ id: string; name: string; authEnabled: boolean; ipRules: unknown[] }> } }>)
        .then((j) => { if (j.success) setAccessLists(j.data.lists as typeof accessLists); })
        .catch(() => {});

      // Only relevant for the hint text on new proxies — whether creating
      // this proxy will also auto-create a Cloudflare DNS record.
      if (!proxy) {
        fetch("/api/settings/cloudflare")
          .then((r) => r.json() as Promise<{ success: boolean; data: { autoDnsEnabled: boolean } }>)
          .then((j) => { if (j.success) setCloudflareAutoDns(j.data.autoDnsEnabled); })
          .catch(() => {});
      }
    }
  }, [open, proxy]);


  async function handleCfProxiedToggle(value: boolean) {
    if (!proxy) return;
    setCfSaving(true);
    const previous = cfProxied;
    setCfProxied(value);
    try {
      const res = await fetch(`/api/proxies/${proxy.id}/cloudflare-proxy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proxied: value }),
      });
      const json = await res.json() as { success: boolean; error?: string };
      if (!json.success) {
        setCfProxied(previous);
        toast({ variant: "destructive", title: "Cloudflare update failed", description: json.error });
        return;
      }
      toast({ title: value ? "Cloudflare proxy enabled" : "Cloudflare proxy disabled" });
      onSaved();
    } catch {
      setCfProxied(previous);
      toast({ variant: "destructive", title: "Cloudflare update failed" });
    } finally {
      setCfSaving(false);
    }
  }

  function handleModeToggle(advanced: boolean) {
    if (!advanced) {
      // Re-parse from the raw text in case it was hand-edited in Advanced.
      syncEasyFromRaw(form.customLocations, form.customServer);
    }
    setShowAdvanced(advanced);
  }

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    if (errors[key]) setErrors((e) => { const n = { ...e }; delete n[key]; return n; });
  }

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!form.domain.trim()) e.domain = "Domain is required";
    if (form.hostType === "PROXY" && !form.forwardHost.trim()) e.forwardHost = "Forward host is required";
    const port = parseInt(form.forwardPort, 10);
    if (form.hostType === "PROXY" && (!port || port < 1 || port > 65535)) e.forwardPort = "Port must be 1–65535";
    if (form.hostType === "PROXY" && (form.backupHost.trim() || form.backupPort.trim())) {
      const bport = parseInt(form.backupPort, 10);
      if (!form.backupHost.trim()) e.backupHost = "Backup host is required when a backup port is set";
      if (!bport || bport < 1 || bport > 65535) e.backupPort = "Port must be 1–65535";
    }
    if (form.hostType === "PROXY") {
      const validWeight = (w: string) => { const n = Number(w); return Number.isInteger(n) && n >= 1 && n <= 100; };
      if (form.extraNodes.length > 0 && !validWeight(form.forwardWeight)) e.nodes = "Weights must be whole numbers from 1 to 100";
      for (const n of form.extraNodes) {
        const nport = parseInt(n.port, 10);
        if (!n.host.trim()) e.nodes = "Every node needs a hostname or IP";
        else if (!nport || nport < 1 || nport > 65535) e.nodes = "Node ports must be 1–65535";
        else if (!validWeight(n.weight)) e.nodes = "Weights must be whole numbers from 1 to 100";
      }
      if (form.lbMethod === "ip_hash" && form.extraNodes.length > 0 && form.backupHost.trim()) {
        e.backupHost = "IP hash cannot be combined with a backup server";
      }
    }
    const lport = parseInt(form.listenPort, 10);
    if (!lport || lport < 1 || lport > 65535) e.listenPort = "Port must be 1–65535";
    if (form.sslEnabled) {
      const hport = parseInt(form.httpsPort, 10);
      if (!hport || hport < 1 || hport > 65535) e.httpsPort = "Port must be 1–65535";
    }
    if (form.hostType === "STATIC") {
      if (!proxy?.staticRevision && !siteFiles.length) e.siteFiles = "Choose an HTML file or website folder";
      if (siteFiles.length && !siteFiles.some(file => file.name === "index.html")) e.siteFiles = "The folder must contain index.html at its root";
      if (siteFiles.length > 2000 || siteFiles.reduce((sum, file) => sum + file.size, 0) > 50 * 1024 * 1024) e.siteFiles = "Upload up to 2000 files and 50 MB";
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function handleSubmit() {
    if (!validate()) return;
    setSaving(true);
    try {
      const body = {
        domain: form.domain.trim().toLowerCase(),
        hostType: form.hostType,
        spaFallback: form.spaFallback,
        forwardScheme: form.forwardScheme,
        forwardHost: form.hostType === "STATIC" ? "localhost" : form.forwardHost.trim(),
        forwardPort: form.hostType === "STATIC" ? 80 : parseInt(form.forwardPort, 10),
        backupHost: form.hostType === "PROXY" && form.backupHost.trim() ? form.backupHost.trim() : null,
        backupPort: form.hostType === "PROXY" && form.backupHost.trim() ? parseInt(form.backupPort, 10) : null,
        extraUpstreams: form.hostType === "PROXY"
          ? form.extraNodes.map((n) => ({ host: n.host.trim(), port: parseInt(n.port, 10), weight: Number(n.weight) }))
          : [],
        forwardWeight: form.extraNodes.length > 0 ? Number(form.forwardWeight) : 1,
        lbMethod: form.lbMethod,
        offlinePage: form.hostType === "PROXY" && form.offlinePage,
        listenPort: parseInt(form.listenPort, 10),
        httpsPort: parseInt(form.httpsPort, 10),
        sslEnabled: form.sslEnabled,
        forceHttps: form.forceHttps,
        http2: form.http2,
        websocket: form.websocket,
        accessLog: form.accessLog,
        errorLog: form.errorLog,
        customLocations: form.customLocations.trim(),
        customServer: form.customServer.trim(),
        certificateId: form.certificateId || undefined,
        accessListId: form.accessListId ?? null,
      };

      const hostId = proxy?.id ?? savedHostId;
      const url = hostId ? `/api/proxies/${hostId}` : "/api/proxies";
      const method = hostId ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const json = await res.json() as {
        success: boolean;
        data?: { proxy: { id: string }; nginxTest: NginxTestResult; dnsRecord?: { created: boolean; error?: string }; localDnsRecord?: { created: boolean; error?: string } };
        error?: string;
        details?: Record<string, string[]>;
      };

      if (!res.ok) {
        if (json.details) {
          const e: Record<string, string> = {};
          for (const [k, v] of Object.entries(json.details)) {
            e[k] = v[0] ?? "Invalid";
          }
          setErrors(e);
        } else {
          toast({ variant: "destructive", title: "Save failed", description: json.error });
        }
        return;
      }

      if (!hostId && json.data?.proxy.id) setSavedHostId(json.data.proxy.id);
      setTestResult(json.data?.nginxTest ?? null);

      if (json.data?.nginxTest?.success === false) {
        toast({
          variant: "destructive",
          title: "Proxy saved but nginx config failed",
          description: "Check the test output below",
        });
        return;
      }

      if (form.hostType === "STATIC" && siteFiles.length && json.data?.proxy.id) {
        const upload = new FormData();
        for (const file of siteFiles) upload.append("files", file, file.name);
        const response = await fetch(`/api/proxies/${json.data.proxy.id}/files`, { method: "POST", body: upload });
        const result = await response.json() as { error?: string; data?: { nginxTest: NginxTestResult } };
        if (!response.ok || !result.data?.nginxTest.success) {
          setTestResult(result.data?.nginxTest ?? null);
          toast({ variant: "destructive", title: "Website upload failed", description: result.error ?? result.data?.nginxTest.output });
          return;
        }
        setSiteFiles([]);
      }
      toast({ title: isEdit ? "Proxy updated" : "Proxy created", description: form.domain });

      if (json.data?.localDnsRecord && !json.data.localDnsRecord.created) {
        toast({ variant: "destructive", title: "Local DNS update failed", description: json.data.localDnsRecord.error });
      }
      if (json.data?.dnsRecord && !json.data.dnsRecord.created) {
        toast({
          variant: "destructive",
          title: "Cloudflare DNS record not created",
          description: json.data.dnsRecord.error,
        });
      }

      onSaved();
    } catch {
      toast({ variant: "destructive", title: "Save failed" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Proxy Host" : "Add Proxy Host"}</DialogTitle>
        </DialogHeader>

        <Tabs defaultValue="general">
          <TabsList className="w-full">
            <TabsTrigger value="general" className="flex-1">General</TabsTrigger>
            <TabsTrigger value="ssl" className="flex-1">SSL</TabsTrigger>
            <TabsTrigger value="advanced" className="flex-1">Advanced</TabsTrigger>
            <TabsTrigger value="access" className="flex-1">Access</TabsTrigger>
          </TabsList>

          {/* ── General ───────────────────────────────────────────────── */}
          <TabsContent value="general" className="space-y-4 mt-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="col-span-2 space-y-2">
                <Label htmlFor="domain">
                  Domain Name <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="domain"
                  placeholder="example.com"
                  value={form.domain}
                  onChange={(e) => set("domain", e.target.value)}
                  className={errors.domain ? "border-destructive" : ""}
                  disabled={isEdit}
                />
                {errors.domain && <p className="text-xs text-destructive">{errors.domain}</p>}
                {!isEdit && cloudflareAutoDns && (
                  <p className="text-xs text-muted-foreground">A Cloudflare DNS record will be created automatically.</p>
                )}
                {isEdit && cfRecordId && (
                  <div className="flex items-center justify-between gap-2 p-3 rounded-lg border border-border/50 bg-accent/20">
                    <div>
                      <p className="text-sm font-medium">Cloudflare Proxy</p>
                      <p className="text-xs text-muted-foreground">Proxy this domain through Cloudflare (orange cloud) instead of DNS-only.</p>
                    </div>
                    <Switch checked={cfProxied} onCheckedChange={handleCfProxiedToggle} disabled={cfSaving} />
                  </div>
                )}
              </div>

              <div className="col-span-2 space-y-2">
                <Label>Host type</Label>
                <Select value={form.hostType} onValueChange={(v) => set("hostType", v as FormState["hostType"])}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="PROXY">Reverse proxy</SelectItem>
                    <SelectItem value="STATIC">Static website</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {form.hostType === "STATIC" && (
                <div className="col-span-2 space-y-3 rounded-lg border p-4">
                  <Label>Website files</Label>
                  <p className="text-xs text-muted-foreground">Upload one HTML file, or a folder with index.html at its root. Up to 2000 files and 50 MB. Uploading replaces the complete website.</p>
                  {proxy?.staticRevision && <p className="text-xs text-muted-foreground">A website is already uploaded. Leave these empty to keep it.</p>}
                  <Label htmlFor="site-html">HTML file</Label>
                  <Input id="site-html" type="file" accept=".html,.htm" disabled={saving} onChange={(e) => {
                    const file = e.target.files?.[0];
                    setSiteFiles(file ? [new File([file], "index.html", { type: file.type })] : []);
                  }} />
                  <Label htmlFor="site-folder">Website folder</Label>
                  <Input id="site-folder" type="file" multiple {...{ webkitdirectory: "", directory: "" }} disabled={saving} onChange={(e) => {
                    setSiteFiles(Array.from(e.target.files ?? []).map(file => {
                      const relative = file.webkitRelativePath;
                      return new File([file], relative ? relative.split("/").slice(1).join("/") : file.name, { type: file.type });
                    }));
                  }} />
                  {siteFiles.length > 0 && <p className="text-xs">{siteFiles.length} files selected ({(siteFiles.reduce((sum, f) => sum + f.size, 0) / 1024 / 1024).toFixed(1)} MB)</p>}
                  {errors.siteFiles && <p className="text-xs text-destructive">{errors.siteFiles}</p>}
                  <div className="flex items-center justify-between">
                    <Label htmlFor="spa-fallback">SPA fallback to index.html</Label>
                    <Switch id="spa-fallback" checked={form.spaFallback} onCheckedChange={(v) => set("spaFallback", v)} />
                  </div>
                </div>
              )}
              {form.hostType === "PROXY" && <>
              <div className="space-y-2">
                <Label>Scheme</Label>
                <div className="flex gap-1">
                  {(["http", "https", "grpc", "grpcs"] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => set("forwardScheme", s)}
                      className={`px-3 py-1.5 rounded-md text-sm font-medium border transition-colors ${
                        form.forwardScheme === s
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-background text-muted-foreground border-border hover:border-foreground/40"
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="forwardHost">
                  Forward Hostname / IP <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="forwardHost"
                  placeholder="localhost or 192.168.1.10"
                  value={form.forwardHost}
                  onChange={(e) => set("forwardHost", e.target.value)}
                  className={errors.forwardHost ? "border-destructive" : ""}
                />
                {errors.forwardHost && <p className="text-xs text-destructive">{errors.forwardHost}</p>}
              </div>

              <div className="space-y-2">
                <Label>
                  Forward Port <span className="text-destructive">*</span>
                </Label>
                <div className="flex gap-1">
                  {(["80", "443", "custom"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        setPortMode(m);
                        if (m !== "custom") set("forwardPort", m);
                      }}
                      className={`px-3 py-1.5 rounded-md text-sm font-medium border transition-colors ${
                        portMode === m
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-background text-muted-foreground border-border hover:border-foreground/40"
                      }`}
                    >
                      {m === "custom" ? "Custom" : m}
                    </button>
                  ))}
                  {portMode === "custom" && (
                    <Input
                      id="forwardPort"
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="8080"
                      value={form.forwardPort === "80" || form.forwardPort === "443" ? "" : form.forwardPort}
                      onChange={(e) => set("forwardPort", e.target.value)}
                      className={`w-24 ${errors.forwardPort ? "border-destructive" : ""}`}
                    />
                  )}
                </div>
                {errors.forwardPort && <p className="text-xs text-destructive">{errors.forwardPort}</p>}
              </div>

              <div className="col-span-2 space-y-3 rounded-md border p-3">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>Load balancing</Label>
                    <p className="text-xs text-muted-foreground">
                      Add more backend nodes to spread traffic. The forward host above is node 1; all nodes use the same scheme.
                    </p>
                  </div>
                  <Button
                    type="button" variant="outline" size="sm"
                    disabled={form.extraNodes.length >= 15}
                    onClick={() => set("extraNodes", [...form.extraNodes, { key: ++nodeKey, host: "", port: form.forwardPort, weight: "1" }])}
                  >
                    <PlusCircle className="h-4 w-4 mr-1" /> Add node
                  </Button>
                </div>
                {form.extraNodes.length > 0 && <>
                  <div className="flex items-center gap-2 text-sm">
                    <span className="flex-1 truncate text-muted-foreground">
                      Node 1: {form.forwardHost || "forward host"}:{form.forwardPort}
                    </span>
                    <Label htmlFor="forwardWeight" className="text-xs text-muted-foreground">Weight</Label>
                    <Input
                      id="forwardWeight" type="number" min={1} max={100} className="w-20"
                      value={form.forwardWeight} onChange={(e) => set("forwardWeight", e.target.value)}
                    />
                    <span className="w-9" />
                  </div>
                  {form.extraNodes.map((n, i) => (
                    <div key={n.key} className="flex items-center gap-2">
                      <Input
                        aria-label={`Node ${i + 2} host`} placeholder="192.168.1.21" className="flex-1"
                        value={n.host}
                        onChange={(e) => set("extraNodes", form.extraNodes.map((x) => x.key === n.key ? { ...x, host: e.target.value } : x))}
                      />
                      <Input
                        aria-label={`Node ${i + 2} port`} type="number" min={1} max={65535} placeholder="Port" className="w-24"
                        value={n.port}
                        onChange={(e) => set("extraNodes", form.extraNodes.map((x) => x.key === n.key ? { ...x, port: e.target.value } : x))}
                      />
                      <Input
                        aria-label={`Node ${i + 2} weight`} type="number" min={1} max={100} className="w-20"
                        value={n.weight}
                        onChange={(e) => set("extraNodes", form.extraNodes.map((x) => x.key === n.key ? { ...x, weight: e.target.value } : x))}
                      />
                      <Button
                        type="button" variant="ghost" size="icon" aria-label={`Remove node ${i + 2}`}
                        onClick={() => set("extraNodes", form.extraNodes.filter((x) => x.key !== n.key))}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                  <div className="space-y-1">
                    <Label>Method</Label>
                    <Select value={form.lbMethod} onValueChange={(v) => set("lbMethod", v as LbMethod)}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="round_robin">Round robin: take turns</SelectItem>
                        <SelectItem value="least_conn">Least connections: the least busy node</SelectItem>
                        <SelectItem value="ip_hash">IP hash: each visitor sticks to one node</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      A node that fails is skipped for 15 seconds, then tried again. Higher weight means a larger share of traffic.
                    </p>
                  </div>
                </>}
                {errors.nodes && <p className="text-xs text-destructive">{errors.nodes}</p>}
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <Label htmlFor="offline-page">Offline page</Label>
                    <p className="text-xs text-muted-foreground">
                      When no node (and no backup) answers, show a built-in &quot;temporarily unavailable&quot; page (HTTP 503) instead of 502 Bad Gateway. HTTP/HTTPS only.
                    </p>
                  </div>
                  <Switch id="offline-page" checked={form.offlinePage} onCheckedChange={(v) => set("offlinePage", v)} />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="backupHost">Backup Hostname / IP (optional)</Label>
                <div className="flex gap-2">
                  <Input
                    id="backupHost"
                    placeholder="192.168.1.20"
                    value={form.backupHost}
                    onChange={(e) => set("backupHost", e.target.value)}
                    className={errors.backupHost ? "border-destructive" : ""}
                  />
                  <Input
                    id="backupPort"
                    type="number"
                    min={1}
                    max={65535}
                    placeholder="Port"
                    value={form.backupPort}
                    onChange={(e) => set("backupPort", e.target.value)}
                    className={`w-24 ${errors.backupPort ? "border-destructive" : ""}`}
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  Used only while every node is unreachable or returns 502/503. Same scheme as the nodes.
                </p>
                {errors.backupHost && <p className="text-xs text-destructive">{errors.backupHost}</p>}
                {errors.backupPort && <p className="text-xs text-destructive">{errors.backupPort}</p>}
              </div>

              </>}

              {!form.sslEnabled ? (
                <div className="space-y-2">
                  <Label htmlFor="listenPort">
                    Listen Port <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="listenPort"
                    type="number"
                    min={1}
                    max={65535}
                    placeholder="80"
                    value={form.listenPort}
                    onChange={(e) => set("listenPort", e.target.value)}
                    className={errors.listenPort ? "border-destructive" : ""}
                  />
                  {errors.listenPort && <p className="text-xs text-destructive">{errors.listenPort}</p>}
                </div>
              ) : (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="listenPort">
                      HTTP Port <span className="text-muted-foreground text-xs">(redirect)</span>
                    </Label>
                    <Input
                      id="listenPort"
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="80"
                      value={form.listenPort}
                      onChange={(e) => set("listenPort", e.target.value)}
                      className={errors.listenPort ? "border-destructive" : ""}
                    />
                    {errors.listenPort && <p className="text-xs text-destructive">{errors.listenPort}</p>}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="httpsPort">
                      HTTPS Port <span className="text-destructive">*</span>
                    </Label>
                    <Input
                      id="httpsPort"
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="443"
                      value={form.httpsPort}
                      onChange={(e) => set("httpsPort", e.target.value)}
                      className={errors.httpsPort ? "border-destructive" : ""}
                    />
                    {errors.httpsPort && <p className="text-xs text-destructive">{errors.httpsPort}</p>}
                  </div>
                </>
              )}
            </div>

            {/* Feature toggles */}
            <div className="grid grid-cols-2 gap-3 pt-2">
              {(
                [
                  ...(form.hostType === "PROXY" ? [{ key: "websocket" as const, label: "WebSocket Support", desc: "Enables WS/WSS upgrade headers" }] : []),
                  { key: "http2",     label: "HTTP/2 Support",    desc: "Requires SSL to be enabled" },
                  { key: "accessLog", label: "Access Logging",    desc: "Log all requests to file" },
                  { key: "errorLog",  label: "Error Logging",     desc: "Log errors to file" },
                ] as const
              ).map(({ key, label, desc }) => (
                <div key={key} className="flex items-start justify-between gap-3 p-3 rounded-lg border border-border/50 bg-accent/20">
                  <div>
                    <p className="text-sm font-medium">{label}</p>
                    <p className="text-xs text-muted-foreground">{desc}</p>
                  </div>
                  <Switch
                    checked={form[key]}
                    onCheckedChange={(v) => set(key, v)}
                  />
                </div>
              ))}
            </div>
          </TabsContent>

          {/* ── SSL ──────────────────────────────────────────────────── */}
          <TabsContent value="ssl" className="space-y-4 mt-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between p-4 rounded-lg border border-border/50 bg-accent/20">
                <div>
                  <p className="text-sm font-medium">Enable SSL</p>
                  <p className="text-xs text-muted-foreground">Serve this proxy over HTTPS</p>
                </div>
                <Switch
                  checked={form.sslEnabled}
                  onCheckedChange={(v) => set("sslEnabled", v)}
                />
              </div>

              {form.sslEnabled && (
                <div className="flex items-center justify-between p-4 rounded-lg border border-border/50 bg-accent/20">
                  <div>
                    <p className="text-sm font-medium">Force HTTPS</p>
                    <p className="text-xs text-muted-foreground">Redirect all HTTP traffic to HTTPS</p>
                  </div>
                  <Switch
                    checked={form.forceHttps}
                    onCheckedChange={(v) => set("forceHttps", v)}
                  />
                </div>
              )}

              {form.sslEnabled && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>SSL Certificate</Label>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs gap-1"
                      onClick={() => setShowIssueCert(true)}
                    >
                      <PlusCircle className="w-3 h-3" />
                      Issue New
                    </Button>
                  </div>
                  <Select
                    value={form.certificateId || "none"}
                    onValueChange={(v) => set("certificateId", v === "none" ? "" : v)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select a certificate…" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No certificate selected</SelectItem>
                      {certs.map((cert) => {
                        const days = cert.expiresAt ? daysUntil(cert.expiresAt) : null;
                        return (
                          <SelectItem key={cert.id} value={cert.id}>
                            {cert.domain}
                            {days !== null && (
                              <span className={`ml-2 text-xs ${days < 30 ? "text-warning" : "text-muted-foreground"}`}>
                                ({days}d)
                              </span>
                            )}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                  {certs.length === 0 && (
                    <p className="text-xs text-muted-foreground">
                      No active certificates yet — click &quot;Issue New&quot; above.
                    </p>
                  )}
                </div>
              )}
            </div>
          </TabsContent>

          {/* ── Advanced ─────────────────────────────────────────────── */}
          <TabsContent value="advanced" className="space-y-4 mt-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-medium">Custom Directives</p>
                <p className="text-xs text-muted-foreground">Injected into the generated nginx config.</p>
              </div>
              <div className="flex gap-1">
                {([false, true] as const).map((advanced) => (
                  <button
                    key={String(advanced)}
                    type="button"
                    onClick={() => handleModeToggle(advanced)}
                    className={`px-3 py-1.5 rounded-md text-sm font-medium border transition-colors ${
                      showAdvanced === advanced
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-background text-muted-foreground border-border hover:border-foreground/40"
                    }`}
                  >
                    {advanced ? "Advanced" : "Easy"}
                  </button>
                ))}
              </div>
            </div>

            {showAdvanced ? (
              <>
                <div className="space-y-2">
                  <Label htmlFor="customLocations">Custom Location Directives</Label>
                  <p className="text-xs text-muted-foreground">
                    Injected inside the <code className="bg-muted px-1 rounded">location /</code> block. One directive per line.
                  </p>
                  <Textarea
                    id="customLocations"
                    placeholder={"proxy_cache my_cache;\nclient_max_body_size 100m;"}
                    value={form.customLocations}
                    onChange={(e) => set("customLocations", e.target.value)}
                    rows={5}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="customServer">Custom Server Directives</Label>
                  <p className="text-xs text-muted-foreground">
                    Injected inside the <code className="bg-muted px-1 rounded">server</code> block.
                  </p>
                  <Textarea
                    id="customServer"
                    placeholder={"error_page 502 /502.html;"}
                    value={form.customServer}
                    onChange={(e) => set("customServer", e.target.value)}
                    rows={4}
                  />
                </div>
              </>
            ) : (
              <>
                <DirectiveEasySection
                  title="Custom Location Directives"
                  description={<>Injected inside the <code className="bg-muted px-1 rounded">location /</code> block.</>}
                  presets={LOCATION_DIRECTIVE_PRESETS}
                  rows={locRows}
                  leftover={locLeftover}
                  onChange={(rows) => {
                    setLocRows(rows);
                    set("customLocations", serializeDirectiveRows(rows, locLeftover));
                  }}
                />
                <DirectiveEasySection
                  title="Custom Server Directives"
                  description={<>Injected inside the <code className="bg-muted px-1 rounded">server</code> block.</>}
                  presets={SERVER_DIRECTIVE_PRESETS}
                  rows={srvRows}
                  leftover={srvLeftover}
                  onChange={(rows) => {
                    setSrvRows(rows);
                    set("customServer", serializeDirectiveRows(rows, srvLeftover));
                  }}
                />
              </>
            )}

            <div className="rounded-lg border border-warning/20 bg-warning/5 p-3 text-xs text-muted-foreground">
              Custom directives are validated against a blocklist. Lua, exec, and include path-traversal directives are rejected.
            </div>
          </TabsContent>

          {/* ── Access ───────────────────────────────────────────────────── */}
          <TabsContent value="access" className="space-y-4 mt-4">
            <div>
              <p className="text-sm font-medium">Access List</p>
              <p className="text-xs text-muted-foreground mt-0.5">Restrict this host by IP or require Basic Auth</p>
            </div>
            <select
              className="w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
              value={form.accessListId ?? ""}
              onChange={(e) => set("accessListId", e.target.value || null)}
            >
              <option value="">No restriction</option>
              {accessLists.map((al) => (
                <option key={al.id} value={al.id}>
                  {al.name}
                  {al.authEnabled ? " (Basic Auth)" : ""}
                  {al.ipRules.length > 0 ? ` · ${al.ipRules.length} IP rule${al.ipRules.length !== 1 ? "s" : ""}` : ""}
                </option>
              ))}
            </select>
            {accessLists.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No access lists yet — create one in the{" "}
                <a href="/access-lists" target="_blank" className="underline hover:text-foreground">Access Lists</a>{" "}
                page, then come back here.
              </p>
            )}
          </TabsContent>
        </Tabs>

        {/* Nginx test result */}
        {testResult && (
          <div className={cn(
            "rounded-lg p-3 text-xs font-mono mt-2",
            testResult.success ? "bg-success/10 border border-success/20 text-success" : "bg-destructive/10 border border-destructive/20 text-destructive"
          )}>
            <div className="flex items-center gap-2 mb-1 font-sans font-medium">
              {testResult.success
                ? <><CheckCircle2 className="w-4 h-4" /> Config test passed</>
                : <><XCircle className="w-4 h-4" /> Config test failed</>
              }
            </div>
            <pre className="whitespace-pre-wrap opacity-80">{testResult.output}</pre>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={saving}>
            {saving ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Saving...</> : (isEdit ? "Save Changes" : "Create Proxy")}
          </Button>
        </DialogFooter>
      </DialogContent>

      <IssueCertDialog
        open={showIssueCert}
        onOpenChange={setShowIssueCert}
        defaultDomain={form.domain.trim().toLowerCase()}
        onIssued={handleCertIssued}
      />
    </Dialog>
  );
}
