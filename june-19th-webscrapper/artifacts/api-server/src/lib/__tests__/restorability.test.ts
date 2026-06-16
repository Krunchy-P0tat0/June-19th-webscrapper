/**
 * restorability.test.ts — Phase 1.5.1 regression suite
 *
 * Tests A–E verify that validateRestorableJob() correctly enforces
 * the completion gate: a job must NOT become DONE unless all three
 * required R2 artifacts exist and pass validation.
 *
 *   Artifact layout (cloud keys):
 *     jobs/{jobId}/_manifest.json  — parsed + nodeCount > 0
 *     jobs/{jobId}/_manifest.zip   — exists (non-empty ZIP)
 *     jobs/{jobId}/index.html      — exists + size > 0
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  validateRestorableJob,
  RestorabilityEnforcementError,
} from "../manifest-verifier";
import type { CloudProvider, UploadParams, UploadResult } from "../../cloud/provider";

// ---------------------------------------------------------------------------
// MockCloudProvider — in-memory store with full delete support
// ---------------------------------------------------------------------------

class MockCloudProvider implements CloudProvider {
  readonly providerName = "mock";
  private readonly store = new Map<string, Buffer>();

  isConfigured(): boolean {
    return true;
  }

  async upload(params: UploadParams): Promise<UploadResult> {
    this.store.set(params.key, params.data);
    return {
      provider: "mock",
      key: params.key,
      url: `mock://bucket/${params.key}`,
      skippedAsDuplicate: false,
      bytesUploaded: params.data.length,
      attempts: 1,
      durationMs: 0,
    };
  }

  async verify(key: string): Promise<boolean> {
    return this.store.has(key);
  }

  getPublicUrl(key: string): string {
    return `mock://bucket/${key}`;
  }

  async download(key: string): Promise<Buffer | null> {
    return this.store.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const JOB_ID = "test-job-phase151";

const KEYS = {
  manifestJson: `jobs/${JOB_ID}/_manifest.json`,
  manifestZip:  `jobs/${JOB_ID}/_manifest.zip`,
  rootIndex:    `jobs/${JOB_ID}/index.html`,
} as const;

const VALID_MANIFEST_JSON = JSON.stringify({
  schemaVersion: "1.0",
  id: JOB_ID,
  seedUrl: "https://colincowie.com",
  status: "complete",
  nodes: [
    { id: "node-root", nodeType: "root", status: "complete" },
    { id: "node-1",    nodeType: "article", status: "complete" },
  ],
  seenUrls: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

async function uploadAll(provider: MockCloudProvider): Promise<void> {
  await provider.upload({
    key: KEYS.manifestJson,
    data: Buffer.from(VALID_MANIFEST_JSON),
    contentType: "application/json",
  });
  await provider.upload({
    key: KEYS.manifestZip,
    data: Buffer.from("PK\x03\x04fake-zip-content"),
    contentType: "application/zip",
  });
  await provider.upload({
    key: KEYS.rootIndex,
    data: Buffer.from("<html><body><h1>Colin Cowie Archive</h1></body></html>"),
    contentType: "text/html",
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Phase 1.5.1 — validateRestorableJob completion gate", () => {
  let provider: MockCloudProvider;

  beforeEach(() => {
    provider = new MockCloudProvider();
  });

  // ── Test A ─────────────────────────────────────────────────────────────────

  it("Test A: all artifacts present → restorable: true, grade: PASS", async () => {
    await uploadAll(provider);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(true);
    expect(result.verificationGrade).toBe("PASS");
    expect(result.missingArtifacts).toHaveLength(0);
    expect(result.artifacts.manifestJson).toBe(true);
    expect(result.artifacts.manifestZip).toBe(true);
    expect(result.artifacts.rootIndex).toBe(true);
    expect(result.nodeCount).toBeGreaterThan(0);
  });

  it("Test A: PASS result does NOT trigger RestorabilityEnforcementError", async () => {
    await uploadAll(provider);

    const result = await validateRestorableJob(provider, JOB_ID);

    // Simulate the job-worker gate — should not throw
    expect(() => {
      if (!result.restorable) {
        throw new RestorabilityEnforcementError(
          JOB_ID,
          result.missingArtifacts,
          result.verificationGrade,
        );
      }
    }).not.toThrow();
  });

  // ── Test B ─────────────────────────────────────────────────────────────────

  it("Test B: _manifest.json deleted → restorable: false, completion blocked", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestJson);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).not.toBe("PASS");
    expect(result.missingArtifacts).toContain("_manifest.json");
    expect(result.artifacts.manifestJson).toBe(false);
  });

  it("Test B: gate throws RestorabilityEnforcementError when _manifest.json is missing", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestJson);

    const result = await validateRestorableJob(provider, JOB_ID);
    expect(result.restorable).toBe(false);

    expect(() => {
      if (!result.restorable) {
        throw new RestorabilityEnforcementError(
          JOB_ID,
          result.missingArtifacts,
          result.verificationGrade,
        );
      }
    }).toThrow(RestorabilityEnforcementError);
  });

  // ── Test C ─────────────────────────────────────────────────────────────────

  it("Test C: index.html deleted → restorable: false, completion blocked", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.rootIndex);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).not.toBe("PASS");
    expect(result.missingArtifacts).toContain("index.html");
    expect(result.artifacts.rootIndex).toBe(false);
  });

  it("Test C: gate throws RestorabilityEnforcementError when index.html is missing", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.rootIndex);

    const result = await validateRestorableJob(provider, JOB_ID);
    expect(result.restorable).toBe(false);

    expect(() => {
      if (!result.restorable) {
        throw new RestorabilityEnforcementError(
          JOB_ID,
          result.missingArtifacts,
          result.verificationGrade,
        );
      }
    }).toThrow(RestorabilityEnforcementError);
  });

  // ── Test D ─────────────────────────────────────────────────────────────────

  it("Test D: _manifest.zip deleted → restorable: false, completion blocked", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestZip);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).not.toBe("PASS");
    expect(result.missingArtifacts).toContain("_manifest.zip");
    expect(result.artifacts.manifestZip).toBe(false);
  });

  it("Test D: gate throws RestorabilityEnforcementError when _manifest.zip is missing", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestZip);

    const result = await validateRestorableJob(provider, JOB_ID);
    expect(result.restorable).toBe(false);

    expect(() => {
      if (!result.restorable) {
        throw new RestorabilityEnforcementError(
          JOB_ID,
          result.missingArtifacts,
          result.verificationGrade,
        );
      }
    }).toThrow(RestorabilityEnforcementError);
  });

  // ── Test E ─────────────────────────────────────────────────────────────────

  it("Test E: all three artifacts deleted → restorable: false, grade: FAIL", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestJson);
    await provider.delete(KEYS.manifestZip);
    await provider.delete(KEYS.rootIndex);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).toBe("FAIL");
    expect(result.missingArtifacts).toHaveLength(3);
    expect(result.artifacts.manifestJson).toBe(false);
    expect(result.artifacts.manifestZip).toBe(false);
    expect(result.artifacts.rootIndex).toBe(false);
  });

  it("Test E: gate throws RestorabilityEnforcementError with grade FAIL", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestJson);
    await provider.delete(KEYS.manifestZip);
    await provider.delete(KEYS.rootIndex);

    const result = await validateRestorableJob(provider, JOB_ID);
    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).toBe("FAIL");

    let caughtErr: unknown = null;
    try {
      if (!result.restorable) {
        throw new RestorabilityEnforcementError(
          JOB_ID,
          result.missingArtifacts,
          result.verificationGrade,
        );
      }
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(RestorabilityEnforcementError);
    const err = caughtErr as RestorabilityEnforcementError;
    expect(err.verificationGrade).toBe("FAIL");
    expect(err.missingArtifacts).toHaveLength(3);
    expect(err.message).toContain("cannot be completed");
  });

  // ── Derived properties ─────────────────────────────────────────────────────

  it("PARTIAL_PASS when exactly one artifact is missing", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestZip);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).toBe("PARTIAL_PASS");
    expect(result.missingArtifacts).toHaveLength(1);
  });

  it("PARTIAL_PASS when exactly two artifacts are missing", async () => {
    await uploadAll(provider);
    await provider.delete(KEYS.manifestZip);
    await provider.delete(KEYS.rootIndex);

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).toBe("PARTIAL_PASS");
    expect(result.missingArtifacts).toHaveLength(2);
  });

  it("manifest JSON with 0 nodes → restorable: false (invalid manifest)", async () => {
    const emptyNodesManifest = JSON.stringify({
      schemaVersion: "1.0",
      id: JOB_ID,
      seedUrl: "https://colincowie.com",
      nodes: [],
    });
    await provider.upload({
      key: KEYS.manifestJson,
      data: Buffer.from(emptyNodesManifest),
    });
    await provider.upload({
      key: KEYS.manifestZip,
      data: Buffer.from("PK\x03\x04fake-zip"),
    });
    await provider.upload({
      key: KEYS.rootIndex,
      data: Buffer.from("<html>index</html>"),
    });

    const result = await validateRestorableJob(provider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.nodeCount).toBe(0);
    expect(result.missingArtifacts).toContain("_manifest.json");
  });

  it("RestorabilityEnforcementError carries jobId, missingArtifacts, verificationGrade", () => {
    const err = new RestorabilityEnforcementError(
      "my-job",
      ["_manifest.json", "index.html"],
      "PARTIAL_PASS",
    );
    expect(err.name).toBe("RestorabilityEnforcementError");
    expect(err.jobId).toBe("my-job");
    expect(err.missingArtifacts).toEqual(["_manifest.json", "index.html"]);
    expect(err.verificationGrade).toBe("PARTIAL_PASS");
    expect(err.message).toContain("cannot be completed");
    expect(err.message).toContain("PARTIAL_PASS");
  });

  it("unconfigured provider → restorable: false, grade: FAIL (cloud not set up)", async () => {
    const unconfiguredProvider: CloudProvider = {
      providerName: "noop",
      isConfigured: () => false,
      async upload(_p: UploadParams): Promise<UploadResult> {
        return {
          provider: "noop",
          key: _p.key,
          url: `noop://${_p.key}`,
          skippedAsDuplicate: false,
          bytesUploaded: 0,
          attempts: 0,
          durationMs: 0,
        };
      },
      async verify(_key: string) { return false; },
      getPublicUrl: (key: string) => `noop://${key}`,
      async download(_key: string) { return null; },
    };

    const result = await validateRestorableJob(unconfiguredProvider, JOB_ID);

    expect(result.restorable).toBe(false);
    expect(result.verificationGrade).toBe("FAIL");
  });
});
