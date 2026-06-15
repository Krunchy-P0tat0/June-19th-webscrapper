---
name: R2 Restoration Proof (Phase 1.5.2)
description: Disaster recovery simulation proving a completed crawl can be rebuilt from R2 alone — even with empty DB and missing _manifest.json.
---

## The challenge
Job `060278c8-...` had no DB record and no `_manifest.json` in R2 (silently failed during original crawl). The `_manifest.zip` was written by `archiver` in streaming mode — no central directory, unreadable by AdmZip/Python/yauzl.

## What works
DEFLATE streams are self-delimiting — `zlib.createInflateRaw()` knows when a stream ends even without a central directory. This lets you extract individual entries from a streaming ZIP by scanning for local file headers (`0x04034b50`) and feeding the rest of the buffer to the inflater.

However for this job, `_manifest.json` was NOT in the ZIP at all — only HTML pages and embed JSONs were.

## Recovery strategy
When `_manifest.json` is absent, reconstruct it from R2 raw content:
1. List all `content/**/index.html` keys → parse title, date, `cleanHtml`, image refs from each
2. List all `images/{nodeId}/img_N.ext` keys → build `PortableMediaItem` with `status: "rendered"`
3. Build a complete `PortableManifest` and upload as `_manifest.json`
4. Fire `POST /api/scrape/restore/{jobId}/full` — proof completes with PASS

## Proof result (Jun 15 2026)
- Grade: **PASS** | Duration: 40.4s
- 36 pages restored (103%), 521/522 images restored (100%)
- 181 MB ZIP generated, 558 entries, valid
- Zero DB dependency, zero re-fetches from origin

## Why Phase 1.5.1 matters
The hard gate (`validateRestorableJob`) now blocks job completion if `_manifest.json` can't be uploaded to R2 — preventing future occurrences of this gap.
