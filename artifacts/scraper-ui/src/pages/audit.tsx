import React, { useState, useCallback } from "react";
import { useParams, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  Download,
  FileJson,
  Package,
  CheckCircle2,
  XCircle,
  Clock,
  Globe,
  Image as ImageIcon,
  AlertTriangle,
  Copy,
  Check,
  BarChart2,
  ArrowLeft,
  FolderOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Search,
} from "lucide-react";

const UI_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
void UI_BASE;

function apiUrl(p: string): string {
  return p;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AuditSummary {
  crawlStartTime: string;
  crawlEndTime: string;
  runtimeSeconds: number;
  jobId: string;
  seedUrl: string;
  pagesDiscovered: number;
  pagesCrawled: number;
  pagesSuccessful: number;
  pagesFailed: number;
  mediaDiscovered: number;
  mediaDownloaded: number;
  filesVerified: number;
  zipGenerated: boolean;
  zipSizeBytes: number;
  coverageClassification: "A" | "B" | "C" | "D";
  coveragePercent: number;
  criticalErrors: number;
  totalErrors: number;
}

interface CoverageAnalysis {
  jobId: string;
  seedUrl: string;
  assessmentTime: string;
  pagesQueued: number;
  pagesSuccessfullyCaptured: number;
  pagesPartiallyCaptures?: number;
  pagesMissedEntirely: number;
  pagesWithErrors?: number;
  coveragePercent: number;
  classification: "A" | "B" | "C" | "D";
  classificationLabel: string;
  classificationDescription: string;
  mediaCapture: {
    imagesDiscovered: number;
    imagesCaptured: number;
    imageCaptureRate: number;
  };
}

interface ErrorReport {
  totalErrors: number;
  pageFetchErrors: {
    count: number;
    items: Array<{ url: string; reason: string | null; durationMs: number | null }>;
  };
  mediaDownloadErrors: {
    count: number;
    items: Array<{ url: string; error: string; timestamp: string }>;
  };
  pipelineErrors: Array<{ stage: string; error: string; timestamp: string }>;
}

interface MissingContentReport {
  generatedAt: string;
  jobId: string;
  seedUrl: string;
  coveragePercent: number;
  totalQueued: number;
  totalCaptured: number;
  missingPages: Array<{
    url: string;
    title: string | null;
    depth: number;
    discoverySource: string | null;
    crawlStatus: string;
    statusCode: number | null;
    reason: string | null;
    durationMs: number | null;
  }>;
  partiallyCapturedPages: Array<{
    url: string | undefined;
    title: string | undefined;
    nodeStatus: string;
    imagesTotal: number;
    imagesFailed: number;
    wordCount: number;
  }>;
  failedAssets: Array<{
    sourceUrl: string;
    assetType: string;
    failReason: string | null | undefined;
    mimeType: string | null | undefined;
  }>;
  suspectedCoverageGaps: Array<{
    url: string;
    title: string | null;
    depth: number;
    reason: string;
  }>;
}

interface AuditIndexEntry {
  name: string;
  sizeBytes: number;
  ready: boolean;
}

interface AuditIndex {
  jobId: string;
  reportDir: string;
  files: AuditIndexEntry[];
  finalized: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtBytes(b: number): string {
  if (b === 0) return "0 B";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(2)} MB`;
}

function fmtDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function fmtTs(iso: string): string {
  try {
    return new Date(iso).toLocaleString("en-US", {
      month: "short", day: "numeric", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch { return iso; }
}

function truncUrl(url: string, max = 80): string {
  try {
    const u = new URL(url);
    const s = u.host + u.pathname + (u.search || "");
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  } catch {
    return url.length > max ? url.slice(0, max - 1) + "…" : url;
  }
}

// ---------------------------------------------------------------------------
// Classification badge
// ---------------------------------------------------------------------------

const CLASS_CONFIG = {
  A: { label: "COMPLETE", color: "text-green-400 border-green-400/40 bg-green-400/10", desc: "95%+ captured" },
  B: { label: "HIGH COVERAGE", color: "text-blue-400 border-blue-400/40 bg-blue-400/10", desc: "80–94%" },
  C: { label: "PARTIAL", color: "text-yellow-400 border-yellow-400/40 bg-yellow-400/10", desc: "50–79%" },
  D: { label: "INSUFFICIENT", color: "text-red-400 border-red-400/40 bg-red-400/10", desc: "<50%" },
} as const;

function ClassBadge({ cls }: { cls: "A" | "B" | "C" | "D" }) {
  const cfg = CLASS_CONFIG[cls] ?? CLASS_CONFIG.D;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-bold tracking-wider ${cfg.color}`} style={{ fontSize: "11px" }}>
      {cls} — {cfg.label}
      <span className="font-normal text-current/70">{cfg.desc}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Copy button
// ---------------------------------------------------------------------------

function CopyButton({ text, label = "COPY JSON" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(async () => {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [text]);
  return (
    <button onClick={handleCopy}
      className={`flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-bold tracking-wider transition-colors ${
        copied ? "border-green-400/40 text-green-400 bg-green-400/10" : "border-border text-muted-foreground hover:text-primary hover:border-primary/40"
      }`}>
      {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
      {copied ? "COPIED!" : label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Collapsible JSON viewer
// ---------------------------------------------------------------------------

function JsonViewer({ title, data, defaultOpen = false }: { title: string; data: unknown; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const json = JSON.stringify(data, null, 2);
  return (
    <div className="border border-border rounded bg-card">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-muted/20 transition-colors"
      >
        {open ? <ChevronDown className="w-3 h-3 text-primary shrink-0" /> : <ChevronRight className="w-3 h-3 text-primary shrink-0" />}
        <span className="font-bold text-foreground tracking-widest" style={{ fontSize: "10px" }}>{title}</span>
        <div className="ml-auto">
          <CopyButton text={json} label="COPY" />
        </div>
      </button>
      {open && (
        <pre className="text-xs text-green-400/80 bg-background/60 rounded-b overflow-auto p-3 border-t border-border" style={{ fontSize: "10px", maxHeight: "480px" }}>
          {json}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stat tile
// ---------------------------------------------------------------------------

function StatTile({ label, value, sub, variant = "default" }: {
  label: string; value: string | number; sub?: string;
  variant?: "default" | "success" | "warn" | "error";
}) {
  const valueColor = variant === "success" ? "text-green-400" : variant === "warn" ? "text-yellow-400" : variant === "error" ? "text-red-400" : "text-foreground";
  return (
    <div className="border border-border rounded bg-card p-3 flex flex-col gap-0.5">
      <div className={`font-mono font-bold ${valueColor}`} style={{ fontSize: "22px" }}>{value}</div>
      <div className="font-bold text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>{label}</div>
      {sub && <div className="text-muted-foreground/60" style={{ fontSize: "9px" }}>{sub}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Report file card
// ---------------------------------------------------------------------------

const REPORT_META: Record<string, { icon: React.ReactNode; title: string; description: string }> = {
  "crawl-report.json": { icon: <Globe className="w-4 h-4" />, title: "Crawl Report", description: "URL discovery, per-page fetch results, depth stats" },
  "manifest-report.json": { icon: <BarChart2 className="w-4 h-4" />, title: "Manifest Report", description: "Node graph stats, page/media counts, validation" },
  "media-report.json": { icon: <ImageIcon className="w-4 h-4" />, title: "Media Report", description: "Image/video discovery, download success rate" },
  "upload-report.json": { icon: <Package className="w-4 h-4" />, title: "Upload Report", description: "Cloud upload stats, verification results" },
  "zip-report.json": { icon: <FileJson className="w-4 h-4" />, title: "ZIP Report", description: "Archive size, asset counts, integrity check" },
  "coverage-analysis.json": { icon: <CheckCircle2 className="w-4 h-4" />, title: "Coverage Analysis", description: "A/B/C/D classification, capture rates" },
  "error-report.json": { icon: <AlertTriangle className="w-4 h-4" />, title: "Error Report", description: "All failures by category with reasons" },
  "audit-summary.json": { icon: <BarChart2 className="w-4 h-4" />, title: "Audit Summary", description: "High-level one-page run summary" },
  "missing-content-report.json": { icon: <Search className="w-4 h-4" />, title: "Missing Content", description: "Missing pages, partial captures, failed assets, coverage gaps" },
  "audit-events.ndjson": { icon: <Clock className="w-4 h-4" />, title: "Event Stream", description: "Raw NDJSON event log of every pipeline action" },
};

function ReportCard({ file, jobId }: { file: AuditIndexEntry; jobId: string }) {
  const meta = REPORT_META[file.name] ?? { icon: <FileJson className="w-4 h-4" />, title: file.name, description: "" };
  const downloadUrl = apiUrl(`/api/scrape/audit/${jobId}/report/${file.name}`);
  return (
    <div className="border border-border rounded bg-card p-3 flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <span className="text-primary mt-0.5 shrink-0">{meta.icon}</span>
        <div className="flex-1 min-w-0">
          <div className="font-bold text-foreground" style={{ fontSize: "12px" }}>{meta.title}</div>
          <div className="text-muted-foreground" style={{ fontSize: "10px" }}>{meta.description}</div>
        </div>
      </div>
      <div className="flex items-center gap-2 mt-auto pt-1">
        {file.ready ? (
          <>
            <span className="text-muted-foreground" style={{ fontSize: "10px" }}>{fmtBytes(file.sizeBytes)}</span>
            <span className="text-green-400 flex items-center gap-1" style={{ fontSize: "10px" }}>
              <Check className="w-3 h-3" /> ready
            </span>
          </>
        ) : (
          <span className="text-muted-foreground" style={{ fontSize: "10px" }}>generating…</span>
        )}
        <div className="ml-auto">
          <a
            href={downloadUrl}
            download={file.name}
            className={`flex items-center gap-1 px-2 py-1 rounded border font-bold ${
              file.ready ? "border-primary/40 text-primary hover:bg-primary/10" : "border-border text-muted-foreground cursor-not-allowed pointer-events-none"
            }`}
            style={{ fontSize: "10px" }}
          >
            <Download className="w-3 h-3" />
            DOWNLOAD
          </a>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Coverage Analysis detail panel
// ---------------------------------------------------------------------------

function CoverageDetailPanel({ coverage, jobId }: { coverage: CoverageAnalysis; jobId: string }) {
  return (
    <section className="border border-border rounded bg-card p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div className="font-bold text-foreground tracking-widest" style={{ fontSize: "11px" }}>
          COVERAGE ASSESSMENT — FULL DETAILS
        </div>
        <a
          href={apiUrl(`/api/scrape/audit/${jobId}/report/coverage-analysis.json`)}
          download="coverage-analysis.json"
          className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-primary/40 text-primary hover:bg-primary/10 font-bold"
          style={{ fontSize: "10px" }}
        >
          <Download className="w-3 h-3" /> coverage-analysis.json
        </a>
      </div>

      {/* Primary metric */}
      <div className="flex items-center gap-6 flex-wrap">
        <div>
          <div className="font-mono text-foreground font-bold" style={{ fontSize: "40px" }}>
            {coverage.coveragePercent}%
          </div>
          <div className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>coverage</div>
        </div>
        <div className="flex flex-col gap-2">
          <ClassBadge cls={coverage.classification} />
          <div className="text-muted-foreground" style={{ fontSize: "10px" }}>{coverage.classificationDescription}</div>
          <div className="text-muted-foreground" style={{ fontSize: "9px" }}>Assessed: {fmtTs(coverage.assessmentTime)}</div>
        </div>
        <div className="flex flex-col gap-1.5 border-l border-border pl-6">
          <div className="flex items-center gap-2" style={{ fontSize: "10px" }}>
            <CheckCircle2 className="w-3 h-3 text-green-400" />
            <span className="text-muted-foreground">Pages queued:</span>
            <span className="text-foreground font-bold font-mono">{coverage.pagesQueued}</span>
          </div>
          <div className="flex items-center gap-2" style={{ fontSize: "10px" }}>
            <CheckCircle2 className="w-3 h-3 text-green-400" />
            <span className="text-muted-foreground">Successfully captured:</span>
            <span className="text-green-400 font-bold font-mono">{coverage.pagesSuccessfullyCaptured}</span>
          </div>
          <div className="flex items-center gap-2" style={{ fontSize: "10px" }}>
            <XCircle className="w-3 h-3 text-red-400" />
            <span className="text-muted-foreground">Missed entirely:</span>
            <span className="text-red-400 font-bold font-mono">{coverage.pagesMissedEntirely}</span>
          </div>
          {coverage.pagesWithErrors !== undefined && (
            <div className="flex items-center gap-2" style={{ fontSize: "10px" }}>
              <AlertTriangle className="w-3 h-3 text-yellow-400" />
              <span className="text-muted-foreground">Pages with errors:</span>
              <span className="text-yellow-400 font-bold font-mono">{coverage.pagesWithErrors}</span>
            </div>
          )}
          <div className="flex items-center gap-2" style={{ fontSize: "10px" }}>
            <ImageIcon className="w-3 h-3 text-primary" />
            <span className="text-muted-foreground">Image capture rate:</span>
            <span className="text-foreground font-bold font-mono">{coverage.mediaCapture.imageCaptureRate}%</span>
            <span className="text-muted-foreground">({coverage.mediaCapture.imagesCaptured}/{coverage.mediaCapture.imagesDiscovered})</span>
          </div>
        </div>
      </div>

      {/* Progress bar */}
      <div>
        <div className="flex justify-between text-muted-foreground mb-1" style={{ fontSize: "9px" }}>
          <span>PAGE CAPTURE PROGRESS</span>
          <span>{coverage.pagesSuccessfullyCaptured} / {coverage.pagesQueued}</span>
        </div>
        <div className="h-2 bg-border rounded overflow-hidden">
          <div
            className={`h-full rounded transition-all ${coverage.coveragePercent >= 95 ? "bg-green-400" : coverage.coveragePercent >= 80 ? "bg-blue-400" : coverage.coveragePercent >= 50 ? "bg-yellow-400" : "bg-red-400"}`}
            style={{ width: `${coverage.coveragePercent}%` }}
          />
        </div>
        <div className="flex justify-between text-muted-foreground mt-1" style={{ fontSize: "9px" }}>
          <span>0%</span>
          <span className="text-yellow-400">80% HIGH_COVERAGE</span>
          <span className="text-green-400">95% COMPLETE</span>
        </div>
      </div>

      {/* Raw JSON */}
      <JsonViewer title="RAW coverage-analysis.json" data={coverage} defaultOpen={false} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Error Report detail panel
// ---------------------------------------------------------------------------

function ErrorDetailPanel({ errorReport, jobId }: { errorReport: ErrorReport; jobId: string }) {
  const [pageFilter, setPageFilter] = useState("");
  const [showAll, setShowAll] = useState(false);

  const filteredPageErrors = errorReport.pageFetchErrors.items.filter(e =>
    !pageFilter || e.url.toLowerCase().includes(pageFilter.toLowerCase()) ||
    (e.reason ?? "").toLowerCase().includes(pageFilter.toLowerCase())
  );
  const displayedPageErrors = showAll ? filteredPageErrors : filteredPageErrors.slice(0, 25);

  return (
    <section className="border border-border rounded bg-card p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div className="font-bold text-foreground tracking-widest" style={{ fontSize: "11px" }}>
          ERROR REPORT — FULL DETAILS
        </div>
        <a
          href={apiUrl(`/api/scrape/audit/${jobId}/report/error-report.json`)}
          download="error-report.json"
          className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-primary/40 text-primary hover:bg-primary/10 font-bold"
          style={{ fontSize: "10px" }}
        >
          <Download className="w-3 h-3" /> error-report.json
        </a>
      </div>

      {/* Error counters */}
      <div className="grid grid-cols-3 gap-2">
        <StatTile label="Total Errors" value={errorReport.totalErrors} variant={errorReport.totalErrors > 0 ? "error" : "success"} />
        <StatTile label="Page Fetch Failures" value={errorReport.pageFetchErrors.count} variant={errorReport.pageFetchErrors.count > 0 ? "error" : "success"} />
        <StatTile label="Media Errors" value={errorReport.mediaDownloadErrors.count} variant={errorReport.mediaDownloadErrors.count > 0 ? "warn" : "success"} />
      </div>

      {/* Page fetch errors table */}
      {errorReport.pageFetchErrors.count > 0 && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>
              PAGE FETCH FAILURES ({errorReport.pageFetchErrors.count})
            </div>
            <div className="flex items-center gap-1.5 border border-border rounded px-2 py-1">
              <Search className="w-3 h-3 text-muted-foreground" />
              <input
                type="text"
                placeholder="filter urls…"
                value={pageFilter}
                onChange={e => setPageFilter(e.target.value)}
                className="bg-transparent text-foreground outline-none w-32"
                style={{ fontSize: "10px" }}
              />
            </div>
          </div>
          <div className="border border-border rounded overflow-hidden">
            <div className="grid bg-muted/30 border-b border-border px-3 py-1.5" style={{ gridTemplateColumns: "1fr 120px 70px", fontSize: "9px" }}>
              <span className="text-muted-foreground uppercase tracking-widest">URL</span>
              <span className="text-muted-foreground uppercase tracking-widest">REASON</span>
              <span className="text-muted-foreground uppercase tracking-widest text-right">DURATION</span>
            </div>
            <div className="max-h-72 overflow-y-auto">
              {displayedPageErrors.length === 0 ? (
                <div className="px-3 py-4 text-muted-foreground text-center" style={{ fontSize: "10px" }}>No matches</div>
              ) : (
                displayedPageErrors.map((e, i) => (
                  <div
                    key={i}
                    className="grid px-3 py-1.5 border-b border-border/50 hover:bg-muted/10 transition-colors"
                    style={{ gridTemplateColumns: "1fr 120px 70px", fontSize: "10px" }}
                  >
                    <span className="text-red-400/90 font-mono truncate pr-2" title={e.url}>{truncUrl(e.url)}</span>
                    <span className="text-yellow-400/80 truncate pr-2" title={e.reason ?? ""}>{e.reason ?? "—"}</span>
                    <span className="text-muted-foreground text-right font-mono">{e.durationMs != null ? `${e.durationMs}ms` : "—"}</span>
                  </div>
                ))
              )}
            </div>
            {filteredPageErrors.length > 25 && (
              <div className="px-3 py-2 border-t border-border flex items-center justify-between" style={{ fontSize: "9px" }}>
                <span className="text-muted-foreground">{filteredPageErrors.length - displayedPageErrors.length} more hidden</span>
                <button onClick={() => setShowAll(s => !s)} className="text-primary hover:underline font-bold">
                  {showAll ? "SHOW LESS" : `SHOW ALL ${filteredPageErrors.length}`}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Media errors */}
      {errorReport.mediaDownloadErrors.count > 0 && (
        <div>
          <div className="text-muted-foreground uppercase tracking-widest mb-2" style={{ fontSize: "9px" }}>
            MEDIA DOWNLOAD ERRORS ({errorReport.mediaDownloadErrors.count})
          </div>
          <div className="border border-border rounded overflow-hidden">
            <div className="max-h-48 overflow-y-auto">
              {errorReport.mediaDownloadErrors.items.slice(0, 100).map((e, i) => (
                <div key={i} className="px-3 py-1.5 border-b border-border/50 hover:bg-muted/10 grid gap-2" style={{ gridTemplateColumns: "1fr 180px", fontSize: "10px" }}>
                  <span className="text-yellow-400/80 font-mono truncate" title={e.url}>{truncUrl(e.url)}</span>
                  <span className="text-muted-foreground truncate" title={e.error}>{e.error}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Pipeline errors */}
      {errorReport.pipelineErrors.length > 0 && (
        <div>
          <div className="text-muted-foreground uppercase tracking-widest mb-2" style={{ fontSize: "9px" }}>
            PIPELINE ERRORS ({errorReport.pipelineErrors.length})
          </div>
          <div className="border border-border rounded overflow-hidden max-h-40 overflow-y-auto">
            {errorReport.pipelineErrors.map((e, i) => (
              <div key={i} className="px-3 py-1.5 border-b border-border/50 hover:bg-muted/10 grid gap-2" style={{ gridTemplateColumns: "80px 1fr", fontSize: "10px" }}>
                <span className="text-primary font-bold uppercase">{e.stage}</span>
                <span className="text-red-400/80">{e.error}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Raw JSON */}
      <JsonViewer title="RAW error-report.json" data={errorReport} defaultOpen={false} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Missing Content detail panel
// ---------------------------------------------------------------------------

function MissingContentPanel({ report, jobId }: { report: MissingContentReport; jobId: string }) {
  const [activeTab, setActiveTab] = useState<"missing" | "partial" | "assets" | "gaps">("missing");

  const tabs = [
    { key: "missing" as const, label: "Missing Pages", count: report.missingPages.length, color: "text-red-400" },
    { key: "partial" as const, label: "Partial Captures", count: report.partiallyCapturedPages.length, color: "text-yellow-400" },
    { key: "assets" as const, label: "Failed Assets", count: report.failedAssets.length, color: "text-orange-400" },
    { key: "gaps" as const, label: "Coverage Gaps", count: report.suspectedCoverageGaps.length, color: "text-primary" },
  ];

  return (
    <section className="border border-border rounded bg-card p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div className="font-bold text-foreground tracking-widest" style={{ fontSize: "11px" }}>MISSING CONTENT REPORT</div>
        <a
          href={apiUrl(`/api/scrape/audit/${jobId}/report/missing-content-report.json`)}
          download="missing-content-report.json"
          className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-primary/40 text-primary hover:bg-primary/10 font-bold"
          style={{ fontSize: "10px" }}
        >
          <Download className="w-3 h-3" /> missing-content-report.json
        </a>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-4 gap-2">
        <StatTile label="Missing Pages" value={report.missingPages.length} variant={report.missingPages.length > 0 ? "error" : "success"} />
        <StatTile label="Partial Captures" value={report.partiallyCapturedPages.length} variant={report.partiallyCapturedPages.length > 0 ? "warn" : "success"} />
        <StatTile label="Failed Assets" value={report.failedAssets.length} variant={report.failedAssets.length > 0 ? "warn" : "success"} />
        <StatTile label="Coverage Gaps" value={report.suspectedCoverageGaps.length} variant={report.suspectedCoverageGaps.length > 0 ? "warn" : "success"} />
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-border">
        {tabs.map(t => (
          <button
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            className={`px-3 py-1.5 font-bold tracking-widest transition-colors border-b-2 -mb-px ${
              activeTab === t.key ? `${t.color} border-current` : "text-muted-foreground border-transparent hover:text-foreground"
            }`}
            style={{ fontSize: "9px" }}
          >
            {t.label} <span className="opacity-70">({t.count})</span>
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="border border-border rounded overflow-hidden">
        {activeTab === "missing" && (
          report.missingPages.length === 0 ? (
            <div className="p-4 text-muted-foreground text-center" style={{ fontSize: "10px" }}>No missing pages 🎉</div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <div className="grid bg-muted/30 border-b border-border px-3 py-1.5" style={{ gridTemplateColumns: "1fr 80px 80px 80px", fontSize: "9px" }}>
                <span className="text-muted-foreground uppercase tracking-widest">URL</span>
                <span className="text-muted-foreground uppercase tracking-widest">STATUS</span>
                <span className="text-muted-foreground uppercase tracking-widest">CODE</span>
                <span className="text-muted-foreground uppercase tracking-widest">DEPTH</span>
              </div>
              {report.missingPages.map((p, i) => (
                <div key={i} className="grid px-3 py-1.5 border-b border-border/50 hover:bg-muted/10" style={{ gridTemplateColumns: "1fr 80px 80px 80px", fontSize: "10px" }}>
                  <span className="text-red-400/90 font-mono truncate pr-2" title={p.url}>{truncUrl(p.url)}</span>
                  <span className="text-muted-foreground font-mono">{p.crawlStatus}</span>
                  <span className="text-muted-foreground font-mono">{p.statusCode ?? "—"}</span>
                  <span className="text-muted-foreground font-mono">{p.depth}</span>
                </div>
              ))}
            </div>
          )
        )}
        {activeTab === "partial" && (
          report.partiallyCapturedPages.length === 0 ? (
            <div className="p-4 text-muted-foreground text-center" style={{ fontSize: "10px" }}>No partial captures</div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <div className="grid bg-muted/30 border-b border-border px-3 py-1.5" style={{ gridTemplateColumns: "1fr 80px 60px 60px", fontSize: "9px" }}>
                <span className="text-muted-foreground uppercase tracking-widest">URL</span>
                <span className="text-muted-foreground uppercase tracking-widest">STATUS</span>
                <span className="text-muted-foreground uppercase tracking-widest">IMGS</span>
                <span className="text-muted-foreground uppercase tracking-widest">WORDS</span>
              </div>
              {report.partiallyCapturedPages.map((p, i) => (
                <div key={i} className="grid px-3 py-1.5 border-b border-border/50 hover:bg-muted/10" style={{ gridTemplateColumns: "1fr 80px 60px 60px", fontSize: "10px" }}>
                  <span className="text-yellow-400/80 font-mono truncate pr-2" title={p.url ?? ""}>{truncUrl(p.url ?? "")}</span>
                  <span className="text-muted-foreground font-mono">{p.nodeStatus}</span>
                  <span className="text-muted-foreground font-mono">{p.imagesFailed}/{p.imagesTotal}</span>
                  <span className="text-muted-foreground font-mono">{p.wordCount}</span>
                </div>
              ))}
            </div>
          )
        )}
        {activeTab === "assets" && (
          report.failedAssets.length === 0 ? (
            <div className="p-4 text-muted-foreground text-center" style={{ fontSize: "10px" }}>No failed assets</div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <div className="grid bg-muted/30 border-b border-border px-3 py-1.5" style={{ gridTemplateColumns: "1fr 80px 1fr", fontSize: "9px" }}>
                <span className="text-muted-foreground uppercase tracking-widest">URL</span>
                <span className="text-muted-foreground uppercase tracking-widest">TYPE</span>
                <span className="text-muted-foreground uppercase tracking-widest">REASON</span>
              </div>
              {report.failedAssets.map((a, i) => (
                <div key={i} className="grid px-3 py-1.5 border-b border-border/50 hover:bg-muted/10" style={{ gridTemplateColumns: "1fr 80px 1fr", fontSize: "10px" }}>
                  <span className="text-orange-400/80 font-mono truncate pr-2" title={a.sourceUrl}>{truncUrl(a.sourceUrl)}</span>
                  <span className="text-muted-foreground font-mono">{a.assetType}</span>
                  <span className="text-muted-foreground truncate" title={a.failReason ?? ""}>{a.failReason ?? "—"}</span>
                </div>
              ))}
            </div>
          )
        )}
        {activeTab === "gaps" && (
          report.suspectedCoverageGaps.length === 0 ? (
            <div className="p-4 text-muted-foreground text-center" style={{ fontSize: "10px" }}>No suspected gaps</div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <div className="grid bg-muted/30 border-b border-border px-3 py-1.5" style={{ gridTemplateColumns: "1fr 40px 1fr", fontSize: "9px" }}>
                <span className="text-muted-foreground uppercase tracking-widest">URL</span>
                <span className="text-muted-foreground uppercase tracking-widest">DEPTH</span>
                <span className="text-muted-foreground uppercase tracking-widest">REASON</span>
              </div>
              {report.suspectedCoverageGaps.map((g, i) => (
                <div key={i} className="grid px-3 py-1.5 border-b border-border/50 hover:bg-muted/10" style={{ gridTemplateColumns: "1fr 40px 1fr", fontSize: "10px" }}>
                  <span className="text-primary/80 font-mono truncate pr-2" title={g.url}>{truncUrl(g.url)}</span>
                  <span className="text-muted-foreground font-mono">{g.depth}</span>
                  <span className="text-muted-foreground truncate" title={g.reason}>{g.reason}</span>
                </div>
              ))}
            </div>
          )
        )}
      </div>

      <JsonViewer title="RAW missing-content-report.json" data={report} defaultOpen={false} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Main Audit page
// ---------------------------------------------------------------------------

export default function AuditPage() {
  const params = useParams<{ jobId: string }>();
  const jobId = params.jobId ?? "";
  const [, setLocation] = useLocation();

  // ── Index (file list + reportDir) ────────────────────────────────────────
  const { data: index, isLoading: indexLoading, error: indexError, refetch: refetchIndex } = useQuery<AuditIndex>({
    queryKey: ["audit-index", jobId],
    queryFn: async () => {
      const r = await fetch(apiUrl(`/api/scrape/audit/${jobId}`));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    refetchInterval: (q) => (q.state.data?.finalized ? false : 5000),
    enabled: !!jobId,
  });

  // ── Summary ─────────────────────────────────────────────────────────────
  const summaryReady = index?.files.some(f => f.name === "audit-summary.json" && f.ready);
  const { data: summary } = useQuery<AuditSummary>({
    queryKey: ["audit-summary", jobId],
    queryFn: async () => {
      const r = await fetch(apiUrl(`/api/scrape/audit/${jobId}/report/audit-summary.json`));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    enabled: !!jobId && !!summaryReady,
  });

  // ── Coverage analysis (full) ─────────────────────────────────────────────
  const coverageReady = index?.files.some(f => f.name === "coverage-analysis.json" && f.ready);
  const { data: coverage } = useQuery<CoverageAnalysis>({
    queryKey: ["audit-coverage", jobId],
    queryFn: async () => {
      const r = await fetch(apiUrl(`/api/scrape/audit/${jobId}/report/coverage-analysis.json`));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    enabled: !!jobId && !!coverageReady,
  });

  // ── Error report (full) ──────────────────────────────────────────────────
  const errorReady = index?.files.some(f => f.name === "error-report.json" && f.ready);
  const { data: errorReport } = useQuery<ErrorReport>({
    queryKey: ["audit-errors", jobId],
    queryFn: async () => {
      const r = await fetch(apiUrl(`/api/scrape/audit/${jobId}/report/error-report.json`));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    enabled: !!jobId && !!errorReady,
  });

  // ── Missing content report (full) ────────────────────────────────────────
  const missingReady = index?.files.some(f => f.name === "missing-content-report.json" && f.ready);
  const { data: missingContent } = useQuery<MissingContentReport>({
    queryKey: ["audit-missing", jobId],
    queryFn: async () => {
      const r = await fetch(apiUrl(`/api/scrape/audit/${jobId}/report/missing-content-report.json`));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    enabled: !!jobId && !!missingReady,
  });

  const bundleUrl = apiUrl(`/api/scrape/audit/${jobId}/bundle`);

  // ── Loading / error states ───────────────────────────────────────────────
  if (indexLoading) {
    return (
      <div className="h-screen bg-background flex items-center justify-center text-muted-foreground" style={{ fontSize: "12px" }}>
        Loading audit reports…
      </div>
    );
  }

  if (indexError || !index) {
    return (
      <div className="h-screen bg-background flex flex-col items-center justify-center gap-4">
        <XCircle className="w-8 h-8 text-red-400" />
        <p className="text-muted-foreground" style={{ fontSize: "12px" }}>
          No audit reports found for job <code className="text-foreground">{jobId.slice(0, 8)}</code>.
        </p>
        <p className="text-muted-foreground" style={{ fontSize: "11px" }}>Reports are generated after the crawl completes.</p>
        <div className="flex gap-2 mt-2">
          <button onClick={() => refetchIndex()} className="px-3 py-1.5 rounded border border-border text-muted-foreground hover:text-primary hover:border-primary/40 font-bold" style={{ fontSize: "10px" }}>
            RETRY
          </button>
          <button onClick={() => setLocation("/")} className="px-3 py-1.5 rounded border border-border text-muted-foreground hover:text-primary hover:border-primary/40 font-bold" style={{ fontSize: "10px" }}>
            BACK TO DASHBOARD
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-background flex flex-col overflow-hidden" style={{ fontFamily: "var(--font-mono, monospace)" }}>

      {/* ── HEADER ──────────────────────────────────────────────────────── */}
      <header className="border-b border-border px-4 py-2 flex items-center gap-3 shrink-0 bg-card">
        <button onClick={() => setLocation("/")} className="flex items-center gap-1 text-muted-foreground hover:text-primary">
          <ArrowLeft className="w-3.5 h-3.5" />
        </button>
        <span className="font-bold tracking-widest text-primary" style={{ fontSize: "13px" }}>AUDIT_REPORT</span>
        <span className="text-border mx-1">│</span>
        <span className="text-muted-foreground font-mono" style={{ fontSize: "10px" }}>job: {jobId.slice(0, 8)}…</span>
        {summary && (
          <>
            <span className="text-border mx-1">│</span>
            <ClassBadge cls={summary.coverageClassification} />
          </>
        )}
        {!index.finalized && (
          <>
            <span className="text-border mx-1">│</span>
            <span className="text-yellow-400 flex items-center gap-1" style={{ fontSize: "10px" }}>
              <span className="w-1.5 h-1.5 rounded-full bg-yellow-400 animate-pulse inline-block" />
              GENERATING
            </span>
          </>
        )}
        <div className="ml-auto flex items-center gap-2">
          <a
            href={bundleUrl}
            download={`audit-${jobId.slice(0, 8)}.zip`}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-primary/40 text-primary hover:bg-primary/10 font-bold"
            style={{ fontSize: "10px" }}
          >
            <Package className="w-3 h-3" />
            DOWNLOAD ALL REPORTS
          </a>
        </div>
      </header>

      {/* ── BODY ────────────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto p-4 space-y-6">

        {/* ── Audit directory path ─────────────────────────────────────── */}
        <section className="border border-border rounded bg-card p-3">
          <div className="flex items-start gap-2">
            <FolderOpen className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <div className="text-muted-foreground uppercase tracking-widest mb-1" style={{ fontSize: "9px" }}>AUDIT DIRECTORY (server tmpdir)</div>
              <div className="flex items-center gap-2 flex-wrap">
                <code className="text-foreground font-mono bg-background/60 border border-border rounded px-2 py-0.5 break-all" style={{ fontSize: "10px" }}>
                  {index.reportDir}
                </code>
                <CopyButton text={index.reportDir} label="COPY PATH" />
              </div>
              <div className="text-muted-foreground mt-1" style={{ fontSize: "9px" }}>
                {index.files.filter(f => f.ready).length} of {index.files.length} files ready
                {" · "}
                {fmtBytes(index.files.reduce((s, f) => s + f.sizeBytes, 0))} total
                {" · "}
                Available until server restart
              </div>
            </div>
          </div>
        </section>

        {/* ── Summary stats ─────────────────────────────────────────────── */}
        {summary && (
          <section>
            <div className="text-muted-foreground uppercase tracking-widest mb-2" style={{ fontSize: "9px" }}>
              CRAWL SUMMARY — {summary.seedUrl}
            </div>
            <div className="grid grid-cols-4 lg:grid-cols-8 gap-2 mb-3">
              <StatTile label="Pages Queued" value={summary.pagesDiscovered} />
              <StatTile label="Pages Crawled" value={summary.pagesCrawled} variant={summary.pagesCrawled === summary.pagesDiscovered ? "success" : "warn"} />
              <StatTile label="Successful" value={summary.pagesSuccessful} variant="success" />
              <StatTile label="Failed" value={summary.pagesFailed} variant={summary.pagesFailed > 0 ? "error" : "default"} />
              <StatTile label="Media Found" value={summary.mediaDiscovered} />
              <StatTile label="Downloaded" value={summary.mediaDownloaded} sub={summary.mediaDiscovered > 0 ? `${Math.round((summary.mediaDownloaded / summary.mediaDiscovered) * 100)}%` : undefined} />
              <StatTile label="Runtime" value={fmtDuration(summary.runtimeSeconds)} />
              <StatTile label="ZIP Size" value={fmtBytes(summary.zipSizeBytes)} variant={summary.zipGenerated ? "success" : "warn"} />
            </div>
            <div className="flex items-center gap-4 text-muted-foreground" style={{ fontSize: "10px" }}>
              <span>Started: {fmtTs(summary.crawlStartTime)}</span>
              <span>·</span>
              <span>Completed: {fmtTs(summary.crawlEndTime)}</span>
              {summary.criticalErrors > 0 && (
                <>
                  <span>·</span>
                  <span className="text-red-400 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" />
                    {summary.criticalErrors} critical errors
                  </span>
                </>
              )}
            </div>
          </section>
        )}

        {/* ── Coverage analysis — FULL ───────────────────────────────────── */}
        {coverage && <CoverageDetailPanel coverage={coverage} jobId={jobId} />}

        {/* ── Error report — FULL ─────────────────────────────────────────── */}
        {errorReport && <ErrorDetailPanel errorReport={errorReport} jobId={jobId} />}

        {/* ── Missing content report — FULL ─────────────────────────────── */}
        {missingContent && <MissingContentPanel report={missingContent} jobId={jobId} />}

        {/* ── Report files grid ────────────────────────────────────────────── */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <div className="text-muted-foreground uppercase tracking-widest" style={{ fontSize: "9px" }}>
              ALL REPORT FILES ({index.files.length})
            </div>
            <div className="flex items-center gap-2">
              {!index.finalized && (
                <span className="text-yellow-400/70" style={{ fontSize: "9px" }}>Reports generate after crawl completes</span>
              )}
              <a
                href={bundleUrl}
                download={`audit-${jobId.slice(0, 8)}.zip`}
                className="flex items-center gap-1.5 px-2 py-1 rounded border border-border text-muted-foreground hover:text-primary hover:border-primary/40 font-bold"
                style={{ fontSize: "9px" }}
              >
                <Package className="w-3 h-3" /> DOWNLOAD ALL AS ZIP
              </a>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {index.files.map((file) => (
              <ReportCard key={file.name} file={file} jobId={jobId} />
            ))}
          </div>
        </section>

        {/* ── Audit summary JSON viewer ────────────────────────────────────── */}
        {summary && (
          <section>
            <div className="text-muted-foreground uppercase tracking-widest mb-2" style={{ fontSize: "9px" }}>RAW REPORT VIEWERS</div>
            <div className="space-y-2">
              <JsonViewer title="audit-summary.json" data={summary} defaultOpen={false} />
            </div>
          </section>
        )}

        {/* ── Footer ──────────────────────────────────────────────────────── */}
        <div className="border-t border-border pt-4 flex items-center justify-between text-muted-foreground pb-4" style={{ fontSize: "9px" }}>
          <div className="flex items-center gap-2">
            <FileText className="w-3 h-3" />
            <span>Job ID: <code className="text-foreground">{jobId}</code></span>
          </div>
          <span>Audit dir: <code className="text-foreground">{index.reportDir}</code></span>
        </div>
      </div>
    </div>
  );
}
