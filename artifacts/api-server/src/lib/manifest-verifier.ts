/**
 * manifest-verifier.ts — Manifest R2 verification and job restorability checks.
 *
 * Provides:
 *   ManifestVerificationError   — typed error thrown when verification fails
 *   runManifestVerification     — Stage 10: verify _manifest.json in R2 is valid
 *   validateRestorableJob       — utility: check all 3 required artifacts exist
 *
 * Design contract:
 *   runManifestVerification THROWS ManifestVerificationError when any check fails.
 *   The caller (job-worker Stage 10) must catch it and mark the job FAILED.
 *   validateRestorableJob NEVER throws — it returns a result struct.
 */

import { logger } from "./logger";
import type { CloudProvider } from "../cloud/provider";
import type { PortableManifest } from "./manifest-export";

// ---------------------------------------------------------------------------
// ManifestVerificationError — thrown by runManifestVerification on failure
// ---------------------------------------------------------------------------

export class ManifestVerificationError extends Error {
  constructor(
    public readonly jobId: string,
    public readonly reason: string,
    public readonly detail?: string,
  ) {
    super(
      `ManifestVerificationError [${jobId}]: ${reason}` +
        (detail ? ` — ${detail}` : ""),
    );
    this.name = "ManifestVerificationError";
  }
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export interface ManifestVerificationResult {
  jobId: string;
  checkedAt: string;
  /** true when all checks passed; false only when cloud is not configured */
  passed: boolean;
  /** Whether the cloud provider was configured (false = skipped) */
  cloudConfigured: boolean;
  r2Key: string;
  /** Byte length of the downloaded JSON, 0 when skipped */
  byteSize: number;
  nodeCount: number;
  schemaVersion: string | null;
  durationMs: number;
}

export interface RestorabilityResult {
  restorable: boolean;
  missingArtifacts: string[];
  nodeCount: number;
  artifacts: {
    manifestJson: boolean;
    manifestZip: boolean;
    rootIndex: boolean;
  };
}

// ---------------------------------------------------------------------------
// runManifestVerification — Stage 10
// ---------------------------------------------------------------------------

/**
 * Downloads `jobs/{jobId}/_manifest.json` from the cloud provider and runs
 * five sequential checks:
 *   1. Key exists in R2 (HEAD / verify)
 *   2. Download succeeds and byte size > 0
 *   3. Content is valid JSON
 *   4. JSON has required top-level fields (schemaVersion, id, nodes, seedUrl)
 *   5. nodes array contains at least one entry
 *
 * Returns ManifestVerificationResult on success.
 * Throws ManifestVerificationError on any failure — the caller must treat
 * this as a fatal pipeline error and mark the job FAILED.
 *
 * When cloud is not configured the function returns a vacuously-passing result
 * (cloudConfigured: false) so the pipeline can complete without R2.
 */
export async function runManifestVerification(
  provider: CloudProvider,
  jobId: string,
): Promise<ManifestVerificationResult> {
  const r2Key = `jobs/${jobId}/_manifest.json`;
  const checkedAt = new Date().toISOString();
  const startMs = Date.now();

  if (!provider.isConfigured()) {
    logger.debug(
      { jobId, r2Key },
      "MANIFEST_VERIFIER: cloud not configured — skipping verification",
    );
    return {
      jobId,
      checkedAt,
      passed: true,
      cloudConfigured: false,
      r2Key,
      byteSize: 0,
      nodeCount: 0,
      schemaVersion: null,
      durationMs: 0,
    };
  }

  logger.info(
    { jobId, r2Key, provider: provider.providerName },
    "MANIFEST_VERIFIER: starting manifest verification",
  );

  // ── Check 1: key exists ──────────────────────────────────────────────────
  const exists = await provider.verify(r2Key);
  if (!exists) {
    const durationMs = Date.now() - startMs;
    logger.error(
      { jobId, r2Key, durationMs },
      "MANIFEST_VERIFIER: _manifest.json not found in R2",
    );
    throw new ManifestVerificationError(
      jobId,
      "_manifest.json missing from R2",
      r2Key,
    );
  }

  // ── Check 2: download and confirm non-zero size ──────────────────────────
  const buf = await provider.download(r2Key);
  if (!buf || buf.length === 0) {
    const durationMs = Date.now() - startMs;
    logger.error(
      { jobId, r2Key, durationMs, byteSize: buf?.length ?? 0 },
      "MANIFEST_VERIFIER: _manifest.json empty or unreadable",
    );
    throw new ManifestVerificationError(
      jobId,
      buf === null
        ? "_manifest.json could not be downloaded"
        : "_manifest.json is empty (0 bytes)",
      r2Key,
    );
  }

  const byteSize = buf.length;

  // ── Check 3: valid JSON ──────────────────────────────────────────────────
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch (parseErr) {
    const durationMs = Date.now() - startMs;
    logger.error(
      { jobId, r2Key, byteSize, durationMs },
      "MANIFEST_VERIFIER: _manifest.json is not valid JSON",
    );
    throw new ManifestVerificationError(
      jobId,
      "_manifest.json contains invalid JSON",
      parseErr instanceof Error ? parseErr.message : String(parseErr),
    );
  }

  // ── Check 4: schema validation ───────────────────────────────────────────
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("schemaVersion" in parsed) ||
    !("id" in parsed) ||
    !("nodes" in parsed) ||
    !("seedUrl" in parsed)
  ) {
    const durationMs = Date.now() - startMs;
    logger.error(
      { jobId, r2Key, durationMs },
      "MANIFEST_VERIFIER: _manifest.json schema invalid — missing required fields",
    );
    throw new ManifestVerificationError(
      jobId,
      "_manifest.json schema invalid — missing required fields (schemaVersion, id, nodes, seedUrl)",
      r2Key,
    );
  }

  const manifest = parsed as PortableManifest;

  // ── Check 5: node count > 0 ──────────────────────────────────────────────
  const nodeCount = Array.isArray(manifest.nodes) ? manifest.nodes.length : 0;
  if (nodeCount === 0) {
    const durationMs = Date.now() - startMs;
    logger.error(
      { jobId, r2Key, durationMs },
      "MANIFEST_VERIFIER: _manifest.json contains 0 nodes",
    );
    throw new ManifestVerificationError(
      jobId,
      "_manifest.json has 0 nodes — manifest is empty",
      `nodes.length = ${nodeCount}`,
    );
  }

  const durationMs = Date.now() - startMs;

  logger.info(
    {
      jobId,
      r2Key,
      byteSize,
      nodeCount,
      schemaVersion: manifest.schemaVersion,
      durationMs,
    },
    "MANIFEST_VERIFIER: manifest verification passed — all 5 checks OK",
  );

  return {
    jobId,
    checkedAt,
    passed: true,
    cloudConfigured: true,
    r2Key,
    byteSize,
    nodeCount,
    schemaVersion: manifest.schemaVersion,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// validateRestorableJob — utility (never throws)
// ---------------------------------------------------------------------------

/**
 * Checks whether all three required R2 artifacts for full job restoration exist:
 *   1. jobs/{jobId}/_manifest.json  — portable node graph
 *   2. jobs/{jobId}/_manifest.zip   — full self-contained archive
 *   3. jobs/{jobId}/index.html      — root navigation index
 *
 * When manifest JSON is present its node count is verified (> 0).
 * All three checks run in parallel via Promise.all.
 *
 * Never throws. Always returns a RestorabilityResult.
 */
export async function validateRestorableJob(
  provider: CloudProvider,
  jobId: string,
): Promise<RestorabilityResult> {
  if (!provider.isConfigured()) {
    return {
      restorable: false,
      missingArtifacts: ["cloud provider not configured — cannot verify R2 artifacts"],
      nodeCount: 0,
      artifacts: { manifestJson: false, manifestZip: false, rootIndex: false },
    };
  }

  const keys = {
    manifestJson: `jobs/${jobId}/_manifest.json`,
    manifestZip:  `jobs/${jobId}/_manifest.zip`,
    rootIndex:    `jobs/${jobId}/index.html`,
  };

  const [manifestJsonExists, manifestZipExists, rootIndexExists] =
    await Promise.all([
      provider.verify(keys.manifestJson).catch(() => false),
      provider.verify(keys.manifestZip).catch(() => false),
      provider.verify(keys.rootIndex).catch(() => false),
    ]);

  const missingArtifacts: string[] = [];
  if (!manifestJsonExists) missingArtifacts.push("_manifest.json");
  if (!manifestZipExists)  missingArtifacts.push("_manifest.zip");
  if (!rootIndexExists)    missingArtifacts.push("index.html");

  // Best-effort node count from the manifest JSON
  let nodeCount = 0;
  if (manifestJsonExists) {
    try {
      const buf = await provider.download(keys.manifestJson);
      if (buf && buf.length > 0) {
        const json = JSON.parse(buf.toString("utf8")) as PortableManifest;
        nodeCount = Array.isArray(json.nodes) ? json.nodes.length : 0;
      }
    } catch {
      // Non-fatal — node count stays 0
    }
  }

  const restorable = missingArtifacts.length === 0 && nodeCount > 0;

  logger.info(
    {
      jobId,
      restorable,
      missingArtifacts,
      nodeCount,
      manifestJsonExists,
      manifestZipExists,
      rootIndexExists,
    },
    restorable
      ? "MANIFEST_VERIFIER: job is fully restorable from R2"
      : "MANIFEST_VERIFIER: job is NOT fully restorable — missing artifacts",
  );

  return {
    restorable,
    missingArtifacts,
    nodeCount,
    artifacts: {
      manifestJson: manifestJsonExists,
      manifestZip:  manifestZipExists,
      rootIndex:    rootIndexExists,
    },
  };
}
