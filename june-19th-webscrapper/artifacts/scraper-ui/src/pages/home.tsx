import React, { useState, useEffect, useRef, useCallback, useMemo, useReducer } from "react";
import { useLocation } from "wouter";
import {
  Globe, FileText, Image as ImageIcon, Video, Link as LinkIcon,
  Activity, Terminal, Loader2, CheckCircle2, XCircle, Clock,
  Layers, Play, Download, Square, Search, Code2, AlignLeft, History, Trash2,
} from "lucide-react";
import {
  useScrapeLinks,
  useScrapePackage,
  useGetJobStatus,
  getGetJobStatusQueryKey,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";

const UI_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface RawImage {
  id: string;
  sourceUrl: string;
  status: string;
  storage?: Record<string, string>;
  positionInPage?: string;
}

interface RawNode {
  id: string;
  nodeType: string;
  status: string;
  metadata: { url?: string; title?: string };
  storage?: { localPath?: string; cloudPath?: string };
  relationships?: { links?: Array<{ id: string }> };
  wordCount: number;
  media: { imageCount: number; images: RawImage[]; videoCount: number };
}

interface ManifestResponse {
  id: string;
  status: string;
  seedUrl: string;
  nodeCount: number;
  seenUrlCount: number;
  stats?: Record<string, number>;
  nodes: Record<string, RawNode>;
}

interface PageNodeView extends RawNode {
  depth: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Job History (localStorage)
// ─────────────────────────────────────────────────────────────────────────────

interface JobHistoryEntry {
  jobId: string;
  seedUrl: string;
  completedAt: string;
  pagesTotal: number;
  pagesCompleted: number;
  coveragePercent?: number;
}

const JOB_HISTORY_KEY = "scraper_job_history_v1";
const MAX_HISTORY = 20;

function loadHistory(): JobHistoryEntry[] {
  try {
    const raw = localStorage.getItem(JOB_HISTORY_KEY);
    return raw ? (JSON.parse(raw) as JobHistoryEntry[]) : [];
  } catch { return []; }
}

function saveHistory(entries: JobHistoryEntry[]): void {
  try { localStorage.setItem(JOB_HISTORY_KEY, JSON.stringify(entries.slice(0, MAX_HISTORY))); }
  catch { /* ignore */ }
}

interface LogEntry {
  id: string;
  ts: Date;
  level: "info" | "warn" | "error";
  msg: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────────────────────

function computeDepths(nodes: Record<string, RawNode>): Map<string, number> {
  const depths = new Map<string, number>();
  const root = Object.values(nodes).find(n => n.nodeType === "root");
  if (!root) {
    Object.keys(nodes).forEach(id => depths.set(id, 0));
    return depths;
  }
  const queue: [string, number][] = [[root.id, 0]];
  const visited = new Set<string>([root.id]);
  depths.set(root.id, 0);
  while (queue.length > 0) {
    const [nodeId, depth] = queue.shift()!;
    const node = nodes[nodeId];
    if (!node) continue;
    for (const link of node.relationships?.links ?? []) {
      if (link.id && !visited.has(link.id)) {
        visited.add(link.id);
        depths.set(link.id, depth + 1);
        queue.push([link.id, depth + 1]);
      }
    }
  }
  Object.keys(nodes).forEach(id => { if (!depths.has(id)) depths.set(id, -1); });
  return depths;
}

function truncUrl(url: string, max = 65): string {
  try {
    const u = new URL(url);
    const s = u.host + u.pathname;
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  } catch {
    return url.length > max ? url.slice(0, max - 1) + "…" : url;
  }
}

function fmtTime(d: Date): string {
  return d.toLocaleTimeString("en-US", { hour12: false });
}

function nodeStatusCls(s: string): string {
  switch (s) {
    case "complete":      return "text-green-400 bg-green-400/10 border-green-400/20";
    case "error":         return "text-red-400 bg-red-400/10 border-red-400/20";
    case "fetched":
    case "parsed":        return "text-blue-400 bg-blue-400/10 border-blue-400/20";
    case "media_pending": return "text-yellow-400 bg-yellow-400/10 border-yellow-400/20";
    default:              return "text-muted-foreground bg-muted/30 border-border";
  }
}

function nodeTypeCls(t: string): string {
  switch (t) {
    case "root":       return "text-primary bg-primary/10 border-primary/20";
    case "article":    return "text-cyan-400 bg-cyan-400/10 border-cyan-400/20";
    case "index":      return "text-purple-400 bg-purple-400/10 border-purple-400/20";
    case "pagination": return "text-orange-400 bg-orange-400/10 border-orange-400/20";
    case "asset":      return "text-gray-400 bg-gray-400/10 border-gray-400/20";
    default:           return "text-muted-foreground bg-muted/30 border-border";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Session state model
// ─────────────────────────────────────────────────────────────────────────────

interface CrawlSession {
  mode: "MANIFEST_SCRAPER";
  activeCrawl: boolean;
  manifest: ManifestResponse | null;
  pages: PageNodeView[];
  logs: LogEntry[];
  selectedPage: string | null;
}

type CrawlAction =
  | { type: "RESET" }
  | { type: "SET_ACTIVE"; active: boolean }
  | { type: "SET_MANIFEST"; data: ManifestResponse }
  | { type: "ADD_LOG"; entry: LogEntry }
  | { type: "SELECT_PAGE"; id: string | null }
  | { type: "CLEAR_LOGS" };

const INITIAL_SESSION: CrawlSession = {
  mode: "MANIFEST_SCRAPER",
  activeCrawl: false,
  manifest: null,
  pages: [],
  logs: [],
  selectedPage: null,
};

function derivePages(nodes: Record<string, RawNode>): PageNodeView[] {
  const depths = computeDepths(nodes);
  const order: Record<string, number> = { root: 0, index: 1, article: 2, pagination: 3, asset: 4 };
  return Object.values(nodes)
    .map(n => ({ ...n, depth: depths.get(n.id) ?? -1 }))
    .sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      return (order[a.nodeType] ?? 5) - (order[b.nodeType] ?? 5);
    });
}

function makeLog(level: LogEntry["level"], msg: string): LogEntry {
  return { id: `${Date.now()}-${Math.random()}`, ts: new Date(), level, msg };
}

function sessionReducer(state: CrawlSession, action: CrawlAction): CrawlSession {
  switch (action.type) {
    case "RESET":
      return { ...INITIAL_SESSION };
    case "SET_ACTIVE":
      return { ...state, activeCrawl: action.active };
    case "SET_MANIFEST":
      return {
        ...state,
        manifest: action.data,
        pages: derivePages(action.data.nodes ?? {}),
      };
    case "ADD_LOG":
      return { ...state, logs: [...state.logs.slice(-199), action.entry] };
    case "SELECT_PAGE":
      return { ...state, selectedPage: action.id };
    case "CLEAR_LOGS":
      return { ...state, logs: [] };
    default:
      return state;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-panels
// ─────────────────────────────────────────────────────────────────────────────

function PanelHeader({ icon, label, children }: {
  icon: React.ReactNode; label: string; children?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-border shrink-0 bg-card/60">
      <span className="text-primary shrink-0">{icon}</span>
      <span className="text-primary font-bold tracking-wider" style={{ fontSize: "11px" }}>{label}</span>
      {children && <div className="ml-auto flex items-center gap-2">{children}</div>}
    </div>
  );
}

function Pill({ label, cls }: { label: string; cls: string }) {
  return (
    <span className={`inline-flex items-center px-1.5 py-px rounded border font-mono ${cls}`} style={{ fontSize: "9px" }}>
      {label}
    </span>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main component
// ─────────────────────────────────────────────────────────────────────────────

export default function Home() {
  // ── Input / UI-only state (not session-bound) ───────────────────────────
  const [url, setUrl] = useState("");
  const [includeImages, setIncludeImages] = useState(true);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [nodeFilter, setNodeFilter] = useState("");
  const [manifestView, setManifestView] = useState<"structured" | "raw">("structured");
  const [jobHistory, setJobHistory] = useState<JobHistoryEntry[]>(() => loadHistory());
  const [, setLocation] = useLocation();

  // ── Session state — single source of truth, atomically reset per crawl ──
  const [session, dispatch] = useReducer(sessionReducer, INITIAL_SESSION);

  // Aliases so JSX below needs minimal changes
  const manifest      = session.manifest;
  const nodes         = session.pages;
  const selectedNodeId = session.selectedPage;

  // Stable refs for polling counters — reset alongside session
  const prevNodeCount = useRef(0);
  const prevStatus    = useRef<string | undefined>(undefined);
  const logsEndRef    = useRef<HTMLDivElement>(null);

  const scrapeLinks   = useScrapeLinks();
  const scrapePackage = useScrapePackage();

  // ── Job status polling ──────────────────────────────────────────────────
  const { data: jobStatus } = useGetJobStatus(activeJobId!, {
    query: {
      enabled: !!activeJobId,
      queryKey: getGetJobStatusQueryKey(activeJobId!),
      refetchInterval: (q) => {
        const s = q.state.data?.status;
        return s === "done" || s === "error" ? false : 1500;
      },
    },
  });

  // ── Log helper — dispatches into session ────────────────────────────────
  const addLog = useCallback((level: LogEntry["level"], msg: string) => {
    dispatch({ type: "ADD_LOG", entry: makeLog(level, msg) });
  }, []);

  // ── Manifest polling — binds UI directly to live manifest stream ─────────
  useEffect(() => {
    if (!activeJobId) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch(`/api/scrape/manifest/${activeJobId}`);
        if (!res.ok || cancelled) return;
        const data: ManifestResponse = await res.json();
        if (cancelled) return;
        // Detect new nodes and log them
        const newCount = data.nodeCount;
        if (newCount > prevNodeCount.current) {
          const diff = newCount - prevNodeCount.current;
          dispatch({ type: "ADD_LOG", entry: makeLog("info", `+${diff} page node${diff !== 1 ? "s" : ""} discovered (total: ${newCount})`) });
          prevNodeCount.current = newCount;
        }
        // Always push latest manifest into session — pages re-derived inside reducer
        dispatch({ type: "SET_MANIFEST", data });
      } catch {
        /* manifest not yet available — server may still be initialising */
      }
    };

    const id = setInterval(poll, 2500);
    poll();
    return () => { cancelled = true; clearInterval(id); };
  }, [activeJobId]);

  // ── Job status → session logs ────────────────────────────────────────────
  useEffect(() => {
    if (!jobStatus || jobStatus.status === prevStatus.current) return;
    prevStatus.current = jobStatus.status;
    const active = jobStatus.status === "pending" || jobStatus.status === "running";
    dispatch({ type: "SET_ACTIVE", active });
    if (jobStatus.status === "running")
      dispatch({ type: "ADD_LOG", entry: makeLog("info", `Job running — ${jobStatus.total} pages queued`) });
    if (jobStatus.status === "done")
      dispatch({ type: "ADD_LOG", entry: makeLog("info", `Job complete — ${jobStatus.completed}/${jobStatus.total} pages packaged`) });
    if (jobStatus.status === "error")
      dispatch({ type: "ADD_LOG", entry: makeLog("error", `Job failed: ${jobStatus.errorMessage ?? "unknown error"}`) });
  }, [jobStatus?.status]);

  // ── Auto-scroll logs ────────────────────────────────────────────────────
  useEffect(() => { logsEndRef.current?.scrollIntoView({ behavior: "smooth" }); }, [session.logs]);

  // ── Start crawl — atomically resets ALL session state first ─────────────
  const handleStart = () => {
    if (!url) return;
    // Single RESET clears manifest, pages, logs, selectedPage, activeCrawl
    dispatch({ type: "RESET" });
    prevNodeCount.current = 0;
    prevStatus.current    = undefined;
    setActiveJobId(null);
    // Then immediately log the new crawl start
    dispatch({ type: "ADD_LOG", entry: makeLog("info", `Crawl initiated → ${url}`) });
    dispatch({ type: "SET_ACTIVE", active: true });

    scrapeLinks.mutate(
      { data: { url, crawlAllPages: true } },
      {
        onSuccess: (result) => {
          dispatch({ type: "ADD_LOG", entry: makeLog("info", `Link scan complete — ${result.links.length} links found across ${result.totalPages ?? 1} page(s)`) });
          scrapePackage.mutate(
            { data: { articles: result.links, includeImages } },
            {
              onSuccess: (job) => {
                setActiveJobId(job.jobId);
                dispatch({ type: "ADD_LOG", entry: makeLog("info", `Scrape job queued [${job.jobId.slice(0, 8)}]`) });
              },
              onError: () => dispatch({ type: "ADD_LOG", entry: makeLog("error", "Failed to start package job") }),
            }
          );
        },
        onError: () => dispatch({ type: "ADD_LOG", entry: makeLog("error", "Link scan failed — check URL and try again") }),
      }
    );
  };

  // ── Reset — full session wipe ────────────────────────────────────────────
  const handleReset = () => {
    setActiveJobId(null);
    prevNodeCount.current = 0;
    prevStatus.current    = undefined;
    dispatch({ type: "RESET" });
  };

  // ── Derived from session.pages (already computed in reducer) ─────────────
  const filteredNodes = useMemo(() => {
    if (!nodeFilter.trim()) return nodes;
    const q = nodeFilter.toLowerCase();
    return nodes.filter(n =>
      n.metadata?.url?.toLowerCase().includes(q) ||
      n.metadata?.title?.toLowerCase().includes(q) ||
      n.nodeType.toLowerCase().includes(q) ||
      n.status.toLowerCase().includes(q)
    );
  }, [nodes, nodeFilter]);

  const selectedNode = selectedNodeId ? (manifest?.nodes[selectedNodeId] ?? null) : null;

  const isScanning  = scrapeLinks.isPending;
  const isQueuing   = scrapePackage.isPending;
  const isJobActive = jobStatus?.status === "pending" || jobStatus?.status === "running";
  const isRunning   = isScanning || isQueuing || isJobActive;
  const isJobDone   = jobStatus?.status === "done";

  // ── Persist completed job to history ────────────────────────────────────
  useEffect(() => {
    if (!isJobDone || !activeJobId) return;
    const entry: JobHistoryEntry = {
      jobId: activeJobId,
      seedUrl: url || manifest?.seedUrl || "",
      completedAt: new Date().toISOString(),
      pagesTotal: jobStatus?.total ?? 0,
      pagesCompleted: jobStatus?.completed ?? 0,
      coveragePercent:
        jobStatus?.total && jobStatus?.total > 0
          ? Math.round((jobStatus.completed / jobStatus.total) * 100)
          : undefined,
    };
    setJobHistory(prev => {
      const next = [entry, ...prev.filter(e => e.jobId !== activeJobId)].slice(0, MAX_HISTORY);
      saveHistory(next);
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isJobDone]);

  const crawlPhase =
    isScanning  ? "SCANNING" :
    isQueuing   ? "QUEUING"  :
    isJobActive ? (jobStatus?.status?.toUpperCase() ?? "RUNNING") :
    isJobDone   ? "DONE" :
    jobStatus?.status === "error" ? "ERROR" :
    "IDLE";

  const maxDepth = nodes.length > 0 ? Math.max(...nodes.map(n => n.depth).filter(d => d >= 0)) : 0;

  const manifestStats = useMemo(() => {
    if (!manifest?.nodes) return null;
    const allNodes = Object.values(manifest.nodes);
    const totalMedia = allNodes.reduce((sum, n) => sum + (n.media?.imageCount ?? 0) + (n.media?.videoCount ?? 0), 0);
    const totalLinks = allNodes.reduce((sum, n) => sum + (n.relationships?.links?.length ?? 0), 0);
    const statusCounts: Record<string, number> = {};
    for (const n of allNodes) statusCounts[n.status] = (statusCounts[n.status] ?? 0) + 1;
    const typeCounts: Record<string, number> = {};
    for (const n of allNodes) typeCounts[n.nodeType] = (typeCounts[n.nodeType] ?? 0) + 1;
    return { totalMedia, totalLinks, statusCounts, typeCounts };
  }, [manifest]);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="h-screen flex flex-col bg-background text-foreground font-mono overflow-hidden" style={{ fontSize: "12px" }}>

      {/* ── HEADER ──────────────────────────────────────────────────────── */}
      <header className="border-b border-border px-4 py-2 flex items-center gap-3 shrink-0 bg-card">
        <Globe className="w-4 h-4 text-primary shrink-0" />
        <span className="font-bold tracking-widest text-primary" style={{ fontSize: "13px" }}>SCRAPER_DASH</span>
        <span className="text-border mx-1">│</span>
        <span className={`flex items-center gap-1.5 font-bold tracking-wider ${
          crawlPhase === "DONE"  ? "text-green-400" :
          crawlPhase === "ERROR" ? "text-red-400"   :
          isRunning              ? "text-primary"    : "text-muted-foreground"
        }`} style={{ fontSize: "10px" }}>
          {isRunning && <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse inline-block" />}
          {crawlPhase}
        </span>
        {manifest && (
          <>
            <span className="text-border mx-1">│</span>
            <span className="text-muted-foreground" style={{ fontSize: "10px" }}>
              {manifest.nodeCount} nodes · {manifest.seenUrlCount} seen · depth {maxDepth}
            </span>
          </>
        )}
        {isJobDone && (
          <>
            <a
              href={`/api/scrape/download/${activeJobId}`}
              className="ml-auto flex items-center gap-1.5 text-primary hover:underline font-bold"
              style={{ fontSize: "11px" }}
            >
              <Download className="w-3.5 h-3.5" />
              DOWNLOAD ZIP
            </a>
            <a
              href={`${UI_BASE}/audit/${activeJobId}`}
              className="flex items-center gap-1.5 text-muted-foreground hover:text-primary hover:underline font-bold"
              style={{ fontSize: "11px" }}
            >
              <FileText className="w-3.5 h-3.5" />
              AUDIT REPORT
            </a>
          </>
        )}
      </header>

      {/* ── 3-COLUMN BODY ───────────────────────────────────────────────── */}
      <div className="flex-1 flex overflow-hidden min-h-0">

        {/* ══ LEFT PANEL — CRAWL CONTROL ══════════════════════════════════ */}
        <div className="w-60 border-r border-border flex flex-col overflow-hidden shrink-0">
          <PanelHeader icon={<Activity className="w-3.5 h-3.5" />} label="CRAWL CONTROL" />

          <div className="flex-1 overflow-y-auto p-3 space-y-4">

            {/* URL */}
            <div className="space-y-1.5">
              <Label style={{ fontSize: "9px" }} className="text-muted-foreground uppercase tracking-widest">
                Target URL
              </Label>
              <Input
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder="https://example.com/blog"
                className="h-7 text-xs bg-background border-input"
                disabled={isRunning}
                onKeyDown={e => e.key === "Enter" && !isRunning && url && handleStart()}
              />
            </div>

            {/* Images toggle */}
            <div className="flex items-center gap-2">
              <Switch
                id="imgs"
                checked={includeImages}
                onCheckedChange={setIncludeImages}
                disabled={isRunning}
              />
              <Label htmlFor="imgs" className="text-muted-foreground cursor-pointer" style={{ fontSize: "10px" }}>
                Include images
              </Label>
            </div>

            {/* Start */}
            <Button
              onClick={handleStart}
              disabled={!url || isRunning}
              className="w-full h-8 font-bold tracking-wider"
              size="sm"
            >
              {isRunning
                ? <><Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />RUNNING…</>
                : <><Play className="w-3.5 h-3.5 mr-1.5" />START CRAWL</>}
            </Button>

            {/* Reset */}
            {(activeJobId || manifest) && !isRunning && (
              <Button
                variant="ghost"
                size="sm"
                className="w-full h-7 text-muted-foreground"
                onClick={handleReset}
                style={{ fontSize: "10px" }}
              >
                <Square className="w-3 h-3 mr-1.5" />RESET
              </Button>
            )}

            {/* Stats readout */}
            <div className="space-y-2 pt-3 border-t border-border">
              {[
                ["STATUS",   crawlPhase,
                  crawlPhase === "DONE" ? "text-green-400 font-bold" :
                  crawlPhase === "ERROR"? "text-red-400 font-bold"   :
                  isRunning             ? "text-primary font-bold"    : "text-muted-foreground"],
                activeJobId && ["JOB ID", activeJobId.slice(0, 8) + "…", "text-foreground"],
                manifest   && ["NODES",    String(manifest.nodeCount),  "text-primary font-bold"],
                manifest   && ["SEEN",     String(manifest.seenUrlCount),"text-foreground"],
                manifest   && ["MAX DEPTH",String(maxDepth),            "text-foreground"],
                manifest   && ["MANIFEST", manifest.status.toUpperCase(),"text-muted-foreground"],
              ].filter((x): x is string[] => Boolean(x)).map(([k, v, cls], i) => (
                <div key={i} className="flex justify-between items-center">
                  <span className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>{k}</span>
                  <span className={cls as string} style={{ fontSize: "9px" }}>{v as string}</span>
                </div>
              ))}

              {/* Progress bar */}
              {jobStatus && jobStatus.total > 0 && (
                <div className="space-y-1 pt-1">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>PROGRESS</span>
                    <span className="text-foreground" style={{ fontSize: "9px" }}>
                      {jobStatus.completed}/{jobStatus.total}
                    </span>
                  </div>
                  <Progress
                    value={(jobStatus.completed / jobStatus.total) * 100}
                    className="h-1"
                  />
                </div>
              )}

              {/* Current article */}
              {jobStatus?.currentArticle && (
                <div className="space-y-0.5">
                  <span className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>CURRENT</span>
                  <p className="text-primary truncate" style={{ fontSize: "9px" }} title={jobStatus.currentArticle}>
                    {jobStatus.currentArticle}
                  </p>
                </div>
              )}
            </div>

            {/* Error */}
            {jobStatus?.errorMessage && (
              <div className="bg-destructive/10 border border-destructive/20 rounded p-2 text-destructive space-y-0.5">
                <p className="font-bold uppercase tracking-wider" style={{ fontSize: "9px" }}>Error</p>
                <p style={{ fontSize: "9px" }}>{jobStatus.errorMessage}</p>
              </div>
            )}

            {/* ── Recent Jobs ─────────────────────────────────────────── */}
            {jobHistory.length > 0 && (
              <div className="space-y-1.5 pt-3 border-t border-border">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>
                    <History className="w-3 h-3" /> RECENT JOBS
                  </span>
                  <button
                    onClick={() => {
                      setJobHistory([]);
                      saveHistory([]);
                    }}
                    className="text-muted-foreground hover:text-destructive transition-colors"
                    title="Clear history"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
                <div className="space-y-1">
                  {jobHistory.map((entry) => {
                    const isActive = entry.jobId === activeJobId;
                    const coverage = entry.coveragePercent;
                    const coverageColor =
                      coverage === undefined ? "text-muted-foreground" :
                      coverage >= 95 ? "text-green-400" :
                      coverage >= 80 ? "text-blue-400" :
                      coverage >= 50 ? "text-yellow-400" : "text-red-400";
                    const shortUrl = (() => {
                      try { return new URL(entry.seedUrl).host; }
                      catch { return entry.seedUrl.slice(0, 20); }
                    })();
                    const shortDate = (() => {
                      try {
                        const d = new Date(entry.completedAt);
                        const now = new Date();
                        const diffMs = now.getTime() - d.getTime();
                        const diffMins = Math.floor(diffMs / 60000);
                        if (diffMins < 60) return `${diffMins}m ago`;
                        const diffHours = Math.floor(diffMins / 60);
                        if (diffHours < 24) return `${diffHours}h ago`;
                        return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
                      } catch { return ""; }
                    })();
                    return (
                      <button
                        key={entry.jobId}
                        onClick={() => setLocation(`/audit/${entry.jobId}`)}
                        className={`w-full text-left rounded border px-2 py-1.5 transition-colors hover:border-primary/40 hover:bg-primary/5 ${
                          isActive ? "border-primary/40 bg-primary/5" : "border-border"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-foreground truncate" style={{ fontSize: "9px" }}>{shortUrl}</span>
                          <span className={`font-bold font-mono shrink-0 ${coverageColor}`} style={{ fontSize: "9px" }}>
                            {coverage !== undefined ? `${coverage}%` : "—"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-1 mt-0.5">
                          <span className="text-muted-foreground font-mono" style={{ fontSize: "8px" }}>{entry.jobId.slice(0, 8)}…</span>
                          <span className="text-muted-foreground" style={{ fontSize: "8px" }}>{shortDate}</span>
                        </div>
                        <div className="text-muted-foreground/60 mt-0.5" style={{ fontSize: "8px" }}>
                          {entry.pagesCompleted}/{entry.pagesTotal} pages · tap to view audit
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ══ CENTER PANEL — CRAWL GRAPH ══════════════════════════════════ */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          <PanelHeader icon={<Layers className="w-3.5 h-3.5" />} label="CRAWL GRAPH">
            {nodes.length > 0 && (
              <span className="text-muted-foreground" style={{ fontSize: "9px" }}>
                {filteredNodes.length}/{nodes.length}
              </span>
            )}
            <Input
              value={nodeFilter}
              onChange={e => setNodeFilter(e.target.value)}
              placeholder="filter…"
              className="h-6 w-40 bg-background border-input"
              style={{ fontSize: "10px" }}
            />
          </PanelHeader>

          <div className="flex-1 overflow-y-auto">
            {filteredNodes.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center gap-3 text-muted-foreground select-none">
                {isRunning ? (
                  <>
                    <Loader2 className="w-8 h-8 animate-spin text-primary/40" />
                    <span style={{ fontSize: "11px" }}>Waiting for manifest…</span>
                  </>
                ) : (
                  <>
                    <Globe className="w-10 h-10 opacity-10" />
                    <span style={{ fontSize: "11px" }}>No page nodes yet</span>
                    <span className="text-muted-foreground/50" style={{ fontSize: "9px" }}>
                      Enter a URL and start a crawl
                    </span>
                  </>
                )}
              </div>
            ) : (
              <div className="divide-y divide-border/40">
                {filteredNodes.map(node => {
                  const nodeUrl   = node.metadata?.url ?? "";
                  const nodeTitle = node.metadata?.title;
                  const isSelected = selectedNodeId === node.id;

                  return (
                    <div
                      key={node.id}
                      onClick={() => dispatch({ type: "SELECT_PAGE", id: isSelected ? null : node.id })}
                      className={`flex items-start gap-2 px-3 py-2 cursor-pointer transition-colors hover:bg-muted/20 ${
                        isSelected ? "bg-primary/8 border-l-2 border-l-primary" : ""
                      }`}
                    >
                      {/* Depth + indent */}
                      <div
                        className="shrink-0 flex items-center pt-0.5"
                        style={{ paddingLeft: `${Math.max(0, node.depth) * 10}px` }}
                      >
                        <span className="text-primary/50 font-mono" style={{ fontSize: "8px" }}>
                          {node.depth >= 0 ? `L${node.depth}` : "?"}
                        </span>
                      </div>

                      {/* Content */}
                      <div className="flex-1 min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1 flex-wrap">
                          <Pill label={node.nodeType} cls={nodeTypeCls(node.nodeType)} />
                          <Pill label={node.status}   cls={nodeStatusCls(node.status)} />
                        </div>
                        {nodeTitle && (
                          <p className="text-foreground truncate" style={{ fontSize: "11px" }} title={nodeTitle}>
                            {nodeTitle}
                          </p>
                        )}
                        <p
                          className={`truncate ${nodeTitle ? "text-muted-foreground/70" : "text-foreground"}`}
                          style={{ fontSize: "10px" }}
                          title={nodeUrl}
                        >
                          {truncUrl(nodeUrl, 80)}
                        </p>
                        <div className="flex items-center gap-3 text-muted-foreground">
                          {node.wordCount > 0 && (
                            <span className="flex items-center gap-0.5" style={{ fontSize: "9px" }}>
                              <FileText className="w-2.5 h-2.5" />{node.wordCount.toLocaleString()}w
                            </span>
                          )}
                          {node.media.imageCount > 0 && (
                            <span className="flex items-center gap-0.5" style={{ fontSize: "9px" }}>
                              <ImageIcon className="w-2.5 h-2.5" />{node.media.imageCount}
                            </span>
                          )}
                          {node.media.videoCount > 0 && (
                            <span className="flex items-center gap-0.5" style={{ fontSize: "9px" }}>
                              <Video className="w-2.5 h-2.5" />{node.media.videoCount}
                            </span>
                          )}
                          {(node.relationships?.links?.length ?? 0) > 0 && (
                            <span className="flex items-center gap-0.5" style={{ fontSize: "9px" }}>
                              <LinkIcon className="w-2.5 h-2.5" />{node.relationships!.links!.length}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* ══ RIGHT PANEL — PAGE INSPECTOR + MANIFEST INSPECTOR ═══════════ */}
        <div className="w-72 border-l border-border flex flex-col overflow-hidden shrink-0">
          <PanelHeader icon={<FileText className="w-3.5 h-3.5" />} label="PAGE INSPECTOR" />

          <div className="flex-1 overflow-y-auto">
            {!selectedNode ? (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-muted-foreground select-none p-4">
                <FileText className="w-8 h-8 opacity-10" />
                <span style={{ fontSize: "10px" }}>Select a node to inspect</span>
              </div>
            ) : (
              <div className="p-3 space-y-4">

                {/* URL */}
                <div className="space-y-1">
                  <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>URL</p>
                  <a
                    href={selectedNode.metadata?.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block text-primary hover:underline break-all leading-relaxed"
                    style={{ fontSize: "10px" }}
                  >
                    {selectedNode.metadata?.url ?? "—"}
                  </a>
                </div>

                {/* Title */}
                {selectedNode.metadata?.title && (
                  <div className="space-y-1">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>TITLE</p>
                    <p className="text-foreground leading-relaxed" style={{ fontSize: "11px" }}>
                      {selectedNode.metadata.title}
                    </p>
                  </div>
                )}

                {/* Type + Status */}
                <div className="flex gap-4">
                  <div className="space-y-1">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>TYPE</p>
                    <Pill label={selectedNode.nodeType} cls={nodeTypeCls(selectedNode.nodeType)} />
                  </div>
                  <div className="space-y-1">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>STATUS</p>
                    <Pill label={selectedNode.status} cls={nodeStatusCls(selectedNode.status)} />
                  </div>
                </div>

                {/* Text metrics */}
                <div className="space-y-2 border-t border-border pt-3">
                  <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>TEXT CONTENT</p>
                  <div className="bg-muted/20 border border-border rounded p-2 flex justify-between items-center">
                    <span className="text-muted-foreground" style={{ fontSize: "10px" }}>Word count</span>
                    <span className="text-foreground font-bold" style={{ fontSize: "10px" }}>
                      {selectedNode.wordCount.toLocaleString()}
                    </span>
                  </div>
                </div>

                {/* Media gallery */}
                {selectedNode.media.imageCount > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="flex justify-between items-center">
                      <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>MEDIA</p>
                      <span className="text-muted-foreground" style={{ fontSize: "9px" }}>
                        {selectedNode.media.imageCount}img · {selectedNode.media.videoCount}vid
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {selectedNode.media.images.slice(0, 9).map(img => (
                        <div
                          key={img.id}
                          className="aspect-square bg-muted rounded overflow-hidden border border-border/50 relative"
                        >
                          <img
                            src={img.sourceUrl}
                            alt=""
                            className="w-full h-full object-cover"
                            loading="lazy"
                            onError={e => { (e.target as HTMLImageElement).style.display = "none"; }}
                          />
                          {img.status !== "downloaded" && img.status !== "rendered" && (
                            <div className="absolute inset-0 bg-background/70 flex items-center justify-center">
                              <span
                                className={img.status === "failed" ? "text-red-400" : "text-muted-foreground"}
                                style={{ fontSize: "7px" }}
                              >
                                {img.status}
                              </span>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    {selectedNode.media.imageCount > 9 && (
                      <p className="text-muted-foreground" style={{ fontSize: "9px" }}>
                        +{selectedNode.media.imageCount - 9} more images
                      </p>
                    )}
                  </div>
                )}

                {/* Outbound links */}
                {(selectedNode.relationships?.links?.length ?? 0) > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>
                      OUTBOUND LINKS ({selectedNode.relationships!.links!.length})
                    </p>
                    <div className="space-y-px max-h-40 overflow-y-auto">
                      {selectedNode.relationships!.links!.map((link, i) => {
                        const target = manifest?.nodes[link.id];
                        const label  = target?.metadata?.title ?? truncUrl(target?.metadata?.url ?? link.id, 38);
                        return (
                          <div
                            key={i}
                            onClick={() => link.id && dispatch({ type: "SELECT_PAGE", id: link.id })}
                            className={`flex items-center gap-1.5 px-1.5 py-1 rounded cursor-pointer hover:bg-muted/30 transition-colors ${
                              selectedNodeId === link.id ? "bg-primary/10" : ""
                            }`}
                          >
                            <LinkIcon className="w-2.5 h-2.5 text-muted-foreground shrink-0" />
                            <span className="text-foreground truncate" style={{ fontSize: "10px" }} title={target?.metadata?.url}>
                              {label}
                            </span>
                            {target && (
                              <Pill label={target.status} cls={nodeStatusCls(target.status)} />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Storage */}
                {selectedNode.storage?.localPath && (
                  <div className="space-y-1 border-t border-border pt-3">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>ARCHIVE PATH</p>
                    <p className="text-muted-foreground/70 break-all font-mono" style={{ fontSize: "8px" }}>
                      {selectedNode.storage.localPath}
                    </p>
                  </div>
                )}

              </div>
            )}
          </div>

          {/* ── MANIFEST INSPECTOR ─────────────────────────────────────────── */}
          <div className="h-72 border-t border-border flex flex-col overflow-hidden shrink-0">
            <PanelHeader icon={<Search className="w-3.5 h-3.5" />} label="MANIFEST INSPECTOR">
              {/* View toggle */}
              <div className="flex items-center bg-muted/30 border border-border rounded overflow-hidden">
                <button
                  onClick={() => setManifestView("structured")}
                  title="Structured View"
                  className={`flex items-center gap-1 px-2 py-0.5 transition-colors ${
                    manifestView === "structured"
                      ? "bg-primary/20 text-primary"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  style={{ fontSize: "9px" }}
                >
                  <AlignLeft className="w-3 h-3" />
                  Struct
                </button>
                <button
                  onClick={() => setManifestView("raw")}
                  title="Raw JSON View"
                  className={`flex items-center gap-1 px-2 py-0.5 transition-colors ${
                    manifestView === "raw"
                      ? "bg-primary/20 text-primary"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  style={{ fontSize: "9px" }}
                >
                  <Code2 className="w-3 h-3" />
                  Raw
                </button>
              </div>
            </PanelHeader>

            <div className="flex-1 overflow-y-auto min-h-0">
              {!manifest ? (
                <div className="h-full flex flex-col items-center justify-center gap-2 text-muted-foreground select-none p-4">
                  <Search className="w-7 h-7 opacity-10" />
                  <span style={{ fontSize: "10px" }}>No manifest yet</span>
                  <span className="text-muted-foreground/50" style={{ fontSize: "9px" }}>
                    Start a crawl to inspect the manifest
                  </span>
                </div>
              ) : manifestView === "structured" ? (
                <div className="p-3 space-y-3">

                  {/* 4 key metrics */}
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      { label: "PAGES",      value: manifest.nodeCount,              cls: "text-primary" },
                      { label: "MEDIA ITEMS", value: manifestStats?.totalMedia ?? 0,  cls: "text-cyan-400" },
                      { label: "LINKS",       value: manifestStats?.totalLinks ?? 0,  cls: "text-purple-400" },
                      { label: "MAX DEPTH",   value: maxDepth,                         cls: "text-orange-400" },
                    ].map(({ label, value, cls }) => (
                      <div
                        key={label}
                        className="bg-muted/20 border border-border rounded p-2 space-y-0.5"
                      >
                        <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "8px" }}>{label}</p>
                        <p className={`font-bold tabular-nums ${cls}`} style={{ fontSize: "14px" }}>{value}</p>
                      </div>
                    ))}
                  </div>

                  {/* Node type breakdown */}
                  {manifestStats?.typeCounts && Object.keys(manifestStats.typeCounts).length > 0 && (
                    <div className="space-y-1.5 border-t border-border pt-2">
                      <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "8px" }}>NODE TYPES</p>
                      {Object.entries(manifestStats.typeCounts)
                        .sort((a, b) => b[1] - a[1])
                        .map(([type, count]) => (
                          <div key={type} className="flex items-center gap-2">
                            <span className="w-20 shrink-0">
                              <Pill label={type} cls={nodeTypeCls(type)} />
                            </span>
                            <div className="flex-1 bg-muted/20 rounded-full h-1 overflow-hidden">
                              <div
                                className="h-full bg-primary/40 rounded-full"
                                style={{ width: `${Math.round((count / manifest.nodeCount) * 100)}%` }}
                              />
                            </div>
                            <span className="text-foreground tabular-nums w-5 text-right" style={{ fontSize: "9px" }}>{count}</span>
                          </div>
                        ))}
                    </div>
                  )}

                  {/* Status breakdown */}
                  {manifestStats?.statusCounts && Object.keys(manifestStats.statusCounts).length > 0 && (
                    <div className="space-y-1.5 border-t border-border pt-2">
                      <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "8px" }}>STATUS BREAKDOWN</p>
                      {Object.entries(manifestStats.statusCounts)
                        .sort((a, b) => b[1] - a[1])
                        .map(([status, count]) => (
                          <div key={status} className="flex items-center gap-2">
                            <span className="w-24 shrink-0">
                              <Pill label={status} cls={nodeStatusCls(status)} />
                            </span>
                            <div className="flex-1 bg-muted/20 rounded-full h-1 overflow-hidden">
                              <div
                                className="h-full bg-primary/40 rounded-full"
                                style={{ width: `${Math.round((count / manifest.nodeCount) * 100)}%` }}
                              />
                            </div>
                            <span className="text-foreground tabular-nums w-5 text-right" style={{ fontSize: "9px" }}>{count}</span>
                          </div>
                        ))}
                    </div>
                  )}

                  {/* Manifest metadata */}
                  <div className="space-y-1 border-t border-border pt-2">
                    <p className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "8px" }}>MANIFEST META</p>
                    {[
                      ["ID",        manifest.id.slice(0, 12) + "…"],
                      ["STATUS",    manifest.status],
                      ["SEEN URLS", String(manifest.seenUrlCount)],
                    ].map(([k, v]) => (
                      <div key={k} className="flex justify-between items-center">
                        <span className="text-muted-foreground" style={{ fontSize: "9px" }}>{k}</span>
                        <span className="text-foreground font-mono" style={{ fontSize: "9px" }}>{v}</span>
                      </div>
                    ))}
                  </div>

                </div>
              ) : (
                /* Raw JSON view */
                <div className="p-2">
                  <pre
                    className="text-green-400/80 bg-background/40 rounded p-2 overflow-x-auto whitespace-pre-wrap break-all leading-relaxed"
                    style={{ fontSize: "8px" }}
                  >
                    {JSON.stringify({ id: manifest.id, status: manifest.status, nodeCount: manifest.nodeCount, seenUrlCount: manifest.seenUrlCount, stats: manifest.stats, nodes: manifest.nodes }, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>

        </div>
      </div>

      {/* ── BOTTOM PANEL — SYSTEM LOGS ──────────────────────────────────── */}
      <div className="h-40 border-t border-border flex flex-col overflow-hidden shrink-0">
        <PanelHeader icon={<Terminal className="w-3.5 h-3.5" />} label="SYSTEM LOGS">
          <span className="text-muted-foreground" style={{ fontSize: "9px" }}>{session.logs.length} events</span>
          {session.logs.length > 0 && (
            <button
              onClick={() => dispatch({ type: "CLEAR_LOGS" })}
              className="text-muted-foreground hover:text-foreground transition-colors uppercase tracking-widest"
              style={{ fontSize: "8px" }}
            >
              CLEAR
            </button>
          )}
        </PanelHeader>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 bg-background/60">
          {session.logs.length === 0 ? (
            <div className="flex items-center gap-2 text-muted-foreground/40 py-1 px-1" style={{ fontSize: "10px" }}>
              <span className="text-primary/30">›</span>
              <span>Waiting for events…</span>
            </div>
          ) : (
            session.logs.map(entry => (
              <div key={entry.id} className="flex items-start gap-2" style={{ fontSize: "10px" }}>
                <span className="text-muted-foreground/50 shrink-0 tabular-nums">{fmtTime(entry.ts)}</span>
                <span className={`shrink-0 font-bold w-6 ${
                  entry.level === "error" ? "text-red-400" :
                  entry.level === "warn"  ? "text-yellow-400" : "text-primary"
                }`}>
                  {entry.level === "error" ? "ERR" : entry.level === "warn" ? "WRN" : "INF"}
                </span>
                <span className={`${
                  entry.level === "error" ? "text-red-400" :
                  entry.level === "warn"  ? "text-yellow-400" : "text-foreground/90"
                }`}>
                  {entry.msg}
                </span>
              </div>
            ))
          )}
          <div ref={logsEndRef} />
        </div>
      </div>
    </div>
  );
}
