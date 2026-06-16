import { Router, type IRouter } from "express";
import fs from "fs";
import path from "path";
import os from "os";
import AdmZip from "adm-zip";
import { getAuditLogger } from "../lib/audit-logger";
import {
  scrapeLinks,
  createJob,
  getJob,
} from "../lib/scraper";
import { loadManifest, saveManifest } from "../lib/manifest-store";
import {
  ScrapeLinksBody,
  ScrapePackageBody,
  GetJobStatusParams,
  DownloadJobParams,
} from "@workspace/api-zod";
import { listAllJobs, updateJobZipPath } from "../lib/db-queue";
import {
  regenerateZipFromManifest,
  regeneratedZipPath,
  regeneratedZipExists,
} from "../lib/zip-regenerator";
import { getDefaultCloudProvider } from "../cloud";
import { validateRestorableJob } from "../lib/manifest-verifier";
import { renderManifestJson } from "../lib/manifest-export";
import { renderIndexHtml } from "../lib/renderer";
import { CheckJobRestorabilityParams } from "@workspace/api-zod";
import {
  restoreJobFromR2,
  readRestorationReport,
  restorationReportExists,
} from "../lib/job-restorer";
import { recoverFailedPages } from "../lib/recovery-engine";

const router: IRouter = Router();

router.post("/scrape/links", async (req, res): Promise<void> => {
  const parsed = ScrapeLinksBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    const result = await scrapeLinks(parsed.data.url, parsed.data.crawlAllPages ?? false);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Failed to scrape links");
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to fetch the page",
    });
  }
});

router.post("/scrape/package", async (req, res): Promise<void> => {
  const parsed = ScrapePackageBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { articles, includeImages } = parsed.data;
  if (!articles || articles.length === 0) {
    res.status(400).json({ error: "No articles provided" });
    return;
  }

  let seedUrl = "";
  try {
    seedUrl = articles[0]?.url ? new URL(articles[0].url).origin : "";
  } catch {
    seedUrl = articles[0]?.url ?? "";
  }

  const job = await createJob(
    articles.length,
    seedUrl,
    articles,
    includeImages ?? true
  );

  res.json({
    jobId: job.jobId,
    status: job.status,
    total: job.total,
    completed: job.completed,
    errorMessage: job.errorMessage,
    downloadUrl: job.downloadUrl,
  });
});

router.get("/scrape/status/:jobId", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;
  const params = GetJobStatusParams.safeParse({ jobId: raw });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const job = await getJob(params.data.jobId);
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  res.json({
    jobId: job.jobId,
    status: job.status,
    total: job.total,
    completed: job.completed,
    errorMessage: job.errorMessage,
    downloadUrl: job.downloadUrl,
    currentArticle: job.currentArticle ?? null,
  });
});

// ---------------------------------------------------------------------------
// Download — serves the ZIP for a completed job.
//
// Resolution order:
//   1. Original ZIP at job.zipPath (still on disk after completion)
//   2. Previously regenerated ZIP at the canonical regen path
//   3. On-the-fly regeneration from the persisted manifest
//
// ZIPs are ephemeral — the manifest is the permanent truth source.
// ---------------------------------------------------------------------------

router.get("/scrape/download/:jobId", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;
  const params = DownloadJobParams.safeParse({ jobId: raw });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const jobId = params.data.jobId;
  const job = await getJob(jobId);
  if (!job || job.status !== "done") {
    res.status(404).json({ error: "Job not found or not complete" });
    return;
  }

  // Helper: stream a ZIP file to the response then delete it
  function streamAndDelete(zipPath: string, filename: string, deleteAfter: boolean): void {
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    const stream = fs.createReadStream(zipPath);
    stream.pipe(res);
    if (deleteAfter) {
      stream.on("end", () => fs.unlink(zipPath, () => {}));
    }
  }

  const shortId = jobId.slice(0, 8);

  // 1. Original ZIP still present
  if (job.zipPath && fs.existsSync(job.zipPath)) {
    streamAndDelete(job.zipPath, `articles-${shortId}.zip`, true);
    return;
  }

  // 2. Previously regenerated ZIP already on disk
  if (regeneratedZipExists(jobId)) {
    const regenPath = regeneratedZipPath(jobId);
    streamAndDelete(regenPath, `articles-${shortId}.zip`, true);
    return;
  }

  // 3. Regenerate on-the-fly from manifest
  req.log.info({ jobId }, "DOWNLOAD: ZIP missing — triggering regeneration from manifest");

  const manifest = await loadManifest(jobId);
  if (!manifest) {
    res.status(404).json({
      error: "ZIP file has expired and no manifest is available for regeneration. Re-submit the job.",
    });
    return;
  }

  const previousReport = manifest.output?.regeneration;
  const outputPath = regeneratedZipPath(jobId);

  let report;
  try {
    report = await regenerateZipFromManifest(jobId, manifest, outputPath, {
      allowReFetch: false,
      skipCloudFallback: false,
      concurrency: 4,
      previousReport,
    });
  } catch (err) {
    req.log.error({ jobId, err }, "DOWNLOAD: regeneration threw");
    res.status(500).json({
      error: "ZIP regeneration failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  if (!fs.existsSync(outputPath)) {
    res.status(500).json({ error: "ZIP regeneration produced no output file" });
    return;
  }

  // Persist the regeneration report in the manifest and update the job ZIP path
  if (manifest.output) {
    manifest.output.regeneration = report;
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(jobId, manifest).catch(() => {});
  }
  await updateJobZipPath(
    jobId,
    outputPath,
    `/api/scrape/download/${jobId}`
  ).catch(() => {});

  req.log.info(
    {
      jobId,
      reconstructed: report.reconstructed,
      cloud: report.restoredFromCloud,
      missing: report.missing,
      durationMs: report.durationMs,
    },
    "DOWNLOAD: regenerated ZIP ready — streaming to client"
  );

  streamAndDelete(outputPath, `articles-${shortId}.zip`, true);
});

// ---------------------------------------------------------------------------
// Explicit regeneration endpoint — re-builds ZIP without serving it.
// Returns the regeneration report for diagnostics and monitoring.
// The new ZIP is registered on the job so the next /download picks it up.
// ---------------------------------------------------------------------------

router.post("/scrape/regenerate/:jobId", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;

  const job = await getJob(raw);
  if (!job || job.status !== "done") {
    res.status(404).json({ error: "Job not found or not complete" });
    return;
  }

  const jobId = raw;
  const manifest = await loadManifest(jobId);
  if (!manifest) {
    res.status(404).json({ error: "Manifest not found — cannot regenerate" });
    return;
  }

  const allowReFetch = req.query.allowReFetch === "1" || req.query.allowReFetch === "true";
  const skipCloud = req.query.skipCloud === "1" || req.query.skipCloud === "true";
  const previousReport = manifest.output?.regeneration;

  req.log.info({ jobId, allowReFetch, skipCloud }, "REGENERATE: starting on-demand regeneration");

  const outputPath = regeneratedZipPath(jobId);

  let report;
  try {
    report = await regenerateZipFromManifest(jobId, manifest, outputPath, {
      allowReFetch,
      skipCloudFallback: skipCloud,
      concurrency: 4,
      previousReport,
    });
  } catch (err) {
    req.log.error({ jobId, err }, "REGENERATE: regeneration threw");
    res.status(500).json({
      error: "ZIP regeneration failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  // Persist the report in the manifest
  if (manifest.output) {
    manifest.output.regeneration = report;
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(jobId, manifest).catch(() => {});
  }

  const zipAvailable = fs.existsSync(outputPath);

  // Register the new ZIP path on the job so /download finds it next time
  if (zipAvailable) {
    await updateJobZipPath(
      jobId,
      outputPath,
      `/api/scrape/download/${jobId}`
    ).catch(() => {});
  }

  res.json({
    jobId,
    zipAvailable,
    downloadUrl: zipAvailable ? `/api/scrape/download/${jobId}` : null,
    report: {
      startedAt: report.startedAt,
      completedAt: report.completedAt,
      durationMs: report.durationMs,
      totalAssets: report.totalAssets,
      reconstructed: report.reconstructed,
      restoredFromCloud: report.restoredFromCloud,
      reFetched: report.reFetched,
      missing: report.missing,
      failed: report.failed,
      valid: report.valid,
      resumed: report.resumed,
    },
    // Full per-asset details available separately for large jobs
    assets: report.assets,
  });
});

router.get("/scrape/jobs", async (req, res): Promise<void> => {
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
  const records = await listAllJobs(isNaN(limit) ? 50 : limit);

  const STATUS_MAP: Record<string, string> = {
    queued: "pending",
    running: "running",
    done: "done",
    failed: "error",
    dead_letter: "error",
  };

  const jobs = records.map((r) => ({
    jobId: r.jobId,
    status: (STATUS_MAP[r.status] ?? r.status) as "pending" | "running" | "done" | "error",
    total: r.totalArticles,
    completed: r.completedArticles,
    seedUrl: r.seedUrl,
    downloadUrl: r.downloadUrl ?? null,
    errorMessage: r.errorMessage ?? null,
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
    completedAt: r.completedAt ? new Date(r.completedAt).toISOString() : null,
  }));

  res.json({ jobs });
});

router.get("/scrape/manifest/:jobId", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;

  const job = await getJob(raw);
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  let m = (job as { manifest?: import("../lib/manifest").Manifest }).manifest;
  if (!m) {
    m = await loadManifest(raw) ?? undefined;
  }
  if (!m) {
    res.status(404).json({ error: "Manifest not available for this job" });
    return;
  }

  const nodes: Record<string, object> = {};
  for (const [id, node] of m.nodes.entries()) {
    nodes[id] = {
      id: node.id,
      nodeType: node.nodeType,
      status: node.status,
      metadata: node.metadata,
      storage: node.storage,
      relationships: node.relationships,
      wordCount: node.content.wordCount,
      media: {
        imageCount: node.media.images.length,
        images: node.media.images.map((img) => ({
          id: img.id,
          sourceUrl: img.sourceUrl,
          status: img.status,
          storage: img.storage,
          positionInPage: img.positionInPage,
        })),
        videoCount: node.media.videos.length,
      },
    };
  }

  res.json({
    id: m.id,
    version: m.version,
    status: m.status,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    seedUrl: m.seedUrl,
    config: m.config,
    stats: m.stats,
    seenUrlCount: m.seenUrls.size,
    nodeCount: m.nodes.size,
    nodes,
    regeneration: m.output?.regeneration
      ? {
          startedAt: m.output.regeneration.startedAt,
          completedAt: m.output.regeneration.completedAt,
          durationMs: m.output.regeneration.durationMs,
          totalAssets: m.output.regeneration.totalAssets,
          reconstructed: m.output.regeneration.reconstructed,
          restoredFromCloud: m.output.regeneration.restoredFromCloud,
          reFetched: m.output.regeneration.reFetched,
          missing: m.output.regeneration.missing,
          failed: m.output.regeneration.failed,
          valid: m.output.regeneration.valid,
          resumed: m.output.regeneration.resumed,
        }
      : null,
  });
});

// ---------------------------------------------------------------------------
// Audit report endpoints
// ---------------------------------------------------------------------------

const EXPECTED_AUDIT_FILES = [
  "audit-summary.json",
  "coverage-analysis.json",
  "crawl-report.json",
  "error-report.json",
  "manifest-report.json",
  "media-report.json",
  "upload-report.json",
  "zip-report.json",
  "missing-content-report.json",
  "audit-events.ndjson",
];

router.get("/scrape/audit/:jobId", async (req, res): Promise<void> => {
  const jobId = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;

  const auditLogger = getAuditLogger(jobId);
  const reportDir = auditLogger
    ? auditLogger.getReportDir()
    : path.join(os.tmpdir(), `audit-${jobId}`);

  if (!auditLogger && !fs.existsSync(reportDir)) {
    res.status(404).json({
      error:
        "Audit reports not found. Reports are generated when the crawl completes.",
    });
    return;
  }

  let existingFiles: string[] = [];
  try {
    existingFiles = fs.readdirSync(reportDir);
  } catch {
    existingFiles = [];
  }

  const existingSet = new Set(existingFiles);
  const files = EXPECTED_AUDIT_FILES.map((name) => {
    const filePath = path.join(reportDir, name);
    let sizeBytes = 0;
    if (existingSet.has(name)) {
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {}
    }
    return { name, sizeBytes, ready: sizeBytes > 0 };
  });

  res.json({
    jobId,
    reportDir,
    files,
    finalized: auditLogger ? auditLogger.isFinalized() : true,
  });
});

router.get(
  "/scrape/audit/:jobId/report/:reportName",
  async (req, res): Promise<void> => {
    const jobId = Array.isArray(req.params.jobId)
      ? req.params.jobId[0]
      : req.params.jobId;
    const reportName = Array.isArray(req.params.reportName)
      ? req.params.reportName[0]
      : req.params.reportName;

    // Sanitize: only allow safe filenames (no path traversal)
    if (!/^[\w.-]+$/.test(reportName)) {
      res.status(400).json({ error: "Invalid report name" });
      return;
    }

    const auditLogger = getAuditLogger(jobId);
    const reportDir = auditLogger
      ? auditLogger.getReportDir()
      : path.join(os.tmpdir(), `audit-${jobId}`);

    const filePath = path.join(reportDir, reportName);
    if (!fs.existsSync(filePath)) {
      res
        .status(404)
        .json({ error: `Report file not found: ${reportName}` });
      return;
    }

    if (reportName.endsWith(".ndjson")) {
      res.setHeader("Content-Type", "application/x-ndjson");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${reportName}"`
      );
      fs.createReadStream(filePath).pipe(res as import("stream").Writable);
      return;
    }

    if (reportName.endsWith(".json")) {
      res.setHeader("Content-Type", "application/json");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${reportName}"`
      );
      fs.createReadStream(filePath).pipe(res as import("stream").Writable);
      return;
    }

    res.status(400).json({ error: "Unsupported report file type" });
  }
);

router.get("/scrape/audit/:jobId/bundle", async (req, res): Promise<void> => {
  const jobId = Array.isArray(req.params.jobId)
    ? req.params.jobId[0]
    : req.params.jobId;

  const auditLogger = getAuditLogger(jobId);
  const reportDir = auditLogger
    ? auditLogger.getReportDir()
    : path.join(os.tmpdir(), `audit-${jobId}`);

  if (!fs.existsSync(reportDir)) {
    res.status(404).json({ error: "Audit reports not found" });
    return;
  }

  let files: string[] = [];
  try {
    files = fs.readdirSync(reportDir).filter((f) => f.endsWith(".json") || f.endsWith(".ndjson"));
  } catch {
    res.status(500).json({ error: "Failed to read audit directory" });
    return;
  }

  if (files.length === 0) {
    res.status(404).json({ error: "No audit report files available yet" });
    return;
  }

  try {
    const zip = new AdmZip();
    for (const filename of files) {
      zip.addLocalFile(path.join(reportDir, filename));
    }
    const buffer = zip.toBuffer();
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="audit-${jobId.slice(0, 8)}.zip"`
    );
    res.setHeader("Content-Length", String(buffer.length));
    res.send(buffer);
  } catch (err) {
    req.log.error({ err, jobId }, "AUDIT: bundle ZIP generation failed");
    res.status(500).json({ error: "Failed to generate audit bundle" });
  }
});

// ---------------------------------------------------------------------------
// GET /scrape/jobs/:jobId/restore — check R2 restorability for a job
// ---------------------------------------------------------------------------

router.get("/scrape/jobs/:jobId/restore", async (req, res): Promise<void> => {
  const parsed = CheckJobRestorabilityParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { jobId } = parsed.data;

  const provider = getDefaultCloudProvider();
  const result = await validateRestorableJob(provider, jobId);

  res.json({
    jobId,
    restorable: result.restorable,
    cloudConfigured: provider.isConfigured(),
    artifacts: {
      manifestJson: result.artifacts.manifestJson,
      manifestZip:  result.artifacts.manifestZip,
      rootIndex:    result.artifacts.rootIndex,
    },
    missingArtifacts: result.missingArtifacts,
    nodeCount: result.nodeCount,
  });
});

// ---------------------------------------------------------------------------
// POST /scrape/jobs/:jobId/restore — restore missing R2 artifacts
// ---------------------------------------------------------------------------

router.post("/scrape/jobs/:jobId/restore", async (req, res): Promise<void> => {
  const parsed = CheckJobRestorabilityParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { jobId } = parsed.data;

  const provider = getDefaultCloudProvider();
  if (!provider.isConfigured()) {
    res.status(409).json({ error: "Cloud storage is not configured — cannot restore" });
    return;
  }

  const job = await getJob(jobId);
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const manifest = await loadManifest(jobId);
  if (!manifest) {
    res.status(404).json({ error: "Manifest not found — cannot restore artifacts without a manifest" });
    return;
  }

  // Check current state of R2 before attempting any uploads
  const before = await validateRestorableJob(provider, jobId);

  const attempted: string[] = [];
  const restored: string[] = [];
  const failed: string[] = [];
  const errors: Record<string, string> = {};

  // ── 1. _manifest.json ────────────────────────────────────────────────────
  if (!before.artifacts.manifestJson) {
    const key = `jobs/${jobId}/_manifest.json`;
    attempted.push("_manifest.json");
    try {
      const json = renderManifestJson(manifest);
      await provider.upload({ key, data: Buffer.from(json, "utf8"), checkDuplicate: false });
      restored.push("_manifest.json");
      req.log.info({ jobId, key }, "RESTORE: uploaded _manifest.json");
    } catch (err) {
      failed.push("_manifest.json");
      errors["_manifest.json"] = err instanceof Error ? err.message : String(err);
      req.log.warn({ jobId, err }, "RESTORE: failed to upload _manifest.json");
    }
  }

  // ── 2. _manifest.zip ─────────────────────────────────────────────────────
  if (!before.artifacts.manifestZip) {
    const key = `jobs/${jobId}/_manifest.zip`;
    attempted.push("_manifest.zip");
    const zipPath = job.zipPath ?? regeneratedZipPath(jobId);
    try {
      const { readFile } = await import("fs/promises");
      const buffer = await readFile(zipPath);
      await provider.upload({ key, data: buffer, checkDuplicate: false });
      restored.push("_manifest.zip");
      req.log.info({ jobId, key, zipPath }, "RESTORE: uploaded _manifest.zip");
    } catch (err) {
      failed.push("_manifest.zip");
      errors["_manifest.zip"] = err instanceof Error ? err.message : String(err);
      req.log.warn({ jobId, err }, "RESTORE: failed to upload _manifest.zip");
    }
  }

  // ── 3. index.html ─────────────────────────────────────────────────────────
  if (!before.artifacts.rootIndex) {
    const key = `jobs/${jobId}/index.html`;
    attempted.push("index.html");
    try {
      const renderResult = renderIndexHtml(manifest, manifest.nodes.size, []);
      await provider.upload({ key, data: Buffer.from(renderResult.html, "utf8"), checkDuplicate: false });
      restored.push("index.html");
      req.log.info({ jobId, key }, "RESTORE: uploaded index.html");
    } catch (err) {
      failed.push("index.html");
      errors["index.html"] = err instanceof Error ? err.message : String(err);
      req.log.warn({ jobId, err }, "RESTORE: failed to upload index.html");
    }
  }

  // Re-check to report final state
  const after = await validateRestorableJob(provider, jobId);

  req.log.info(
    { jobId, attempted, restored, failed, restorable: after.restorable },
    "RESTORE: completed"
  );

  res.json({
    jobId,
    attempted,
    restored,
    failed,
    restorable: after.restorable,
    artifacts: {
      manifestJson: after.artifacts.manifestJson,
      manifestZip:  after.artifacts.manifestZip,
      rootIndex:    after.artifacts.rootIndex,
    },
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
  });
});

// ---------------------------------------------------------------------------
// Phase 1.5.2 — Full R2 Restoration Proof
// ---------------------------------------------------------------------------

/**
 * POST /api/scrape/restore/:jobId/full
 *
 * Runs a full disaster recovery simulation for the given job using ONLY
 * Cloudflare R2 artifacts as source of truth. No local cache, no database,
 * no original website access.
 *
 * Returns RestorationReport with classification PASS | PARTIAL_PASS | FAIL.
 * Also writes restoration-report.json to os.tmpdir()/restore-{jobId}/.
 *
 * This is a long-running operation — expect 30s–5min depending on job size.
 */
router.post("/scrape/restore/:jobId/full", async (req, res): Promise<void> => {
  const jobId =
    typeof req.params.jobId === "string"
      ? req.params.jobId
      : String(req.params.jobId);

  if (!jobId || !/^[0-9a-f-]{8,}$/.test(jobId)) {
    res.status(400).json({ error: "Invalid jobId format" });
    return;
  }

  const provider = getDefaultCloudProvider();
  if (!provider.isConfigured()) {
    res.status(503).json({
      error:
        "Cloud provider not configured — R2 credentials required for restoration proof. " +
        "Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_BASE_URL.",
    });
    return;
  }

  req.log.info(
    { jobId, provider: provider.providerName },
    "RESTORE: starting full R2 restoration proof via API"
  );

  try {
    const report = await restoreJobFromR2(provider, jobId);
    res.json(report);
  } catch (err) {
    req.log.error({ err, jobId }, "RESTORE: full restoration threw unexpected error");
    res.status(500).json({
      error: err instanceof Error ? err.message : "Restoration failed",
    });
  }
});

/**
 * GET /api/scrape/restore/:jobId/report
 *
 * Returns the cached RestorationReport from a previous run.
 * Responds 404 if no report has been generated for this job yet.
 */
router.get("/scrape/restore/:jobId/report", async (req, res): Promise<void> => {
  const jobId =
    typeof req.params.jobId === "string"
      ? req.params.jobId
      : String(req.params.jobId);

  if (!restorationReportExists(jobId)) {
    res.status(404).json({
      error: "No restoration report found for this job. Run POST /api/scrape/restore/:jobId/full first.",
    });
    return;
  }

  const report = readRestorationReport(jobId);
  if (!report) {
    res.status(500).json({ error: "Report exists but could not be read" });
    return;
  }

  res.json(report);
});

// ---------------------------------------------------------------------------
// POST /scrape/recover/:jobId — Phase 1.5.3 targeted recovery crawl
//
// Loads the manifest from R2, identifies all nodes with status === "error",
// re-fetches each failed URL with a raised 50 MB stream limit (bypassing the
// standard 10 MB axios cap), and uploads the recovered HTML artifacts back to
// R2 at the node's existing cloudPath.  Returns a full RecoveryReport.
// ---------------------------------------------------------------------------

router.post("/scrape/recover/:jobId", async (req, res): Promise<void> => {
  const jobId =
    typeof req.params.jobId === "string"
      ? req.params.jobId.trim()
      : String(req.params.jobId).trim();

  if (!jobId || !/^[0-9a-f-]{8,}$/i.test(jobId)) {
    res.status(400).json({ error: "Invalid jobId format" });
    return;
  }

  const provider = getDefaultCloudProvider();
  if (!provider.isConfigured()) {
    res.status(503).json({
      error:
        "Cloud provider not configured — R2 credentials required for targeted recovery. " +
        "Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_BASE_URL.",
    });
    return;
  }

  req.log.info(
    { jobId, provider: provider.providerName },
    "RECOVERY: Phase 1.5.3 targeted recovery crawl requested via API"
  );

  try {
    const report = await recoverFailedPages(jobId, provider);
    res.json(report);
  } catch (err) {
    req.log.error({ err, jobId }, "RECOVERY: recovery engine threw unexpected error");
    res.status(500).json({
      error: err instanceof Error ? err.message : "Recovery failed",
    });
  }
});

export default router;
