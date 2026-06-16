# Article Scraper

A full-stack web app that scrapes multi-page article collections from websites and packages them as self-contained ZIP archives.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 8080)
- `pnpm --filter @workspace/article-scraper run dev` — run the frontend (port 24301)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)
- Frontend: React + Vite, TanStack Query, Tailwind CSS v4, shadcn/ui

## Where things live

- `lib/api-spec/openapi.yaml` — OpenAPI spec (source of truth for API contracts)
- `lib/db/src/schema/scrape-jobs.ts` — Drizzle DB schema (scrapeJobsTable, manifestSnapshotsTable)
- `artifacts/api-server/src/lib/` — Server-side scraping engine (scraper, pipeline, job-worker, manifest, etc.)
- `artifacts/api-server/src/routes/scraper.ts` — Scraper API routes
- `artifacts/article-scraper/src/pages/home.tsx` — Main dashboard UI

## Architecture decisions

- Contract-first: OpenAPI spec drives codegen for both Zod schemas (server) and React Query hooks (client)
- Background job worker runs in the same process as the API server (no separate queue service needed)
- Scraping pipeline: crawl frontier → HTML fetch → image extraction → manifest building → ZIP packaging
- Storage provider abstraction supports local ZIP output and cloud (R2/S3) storage
- Jobs persisted in PostgreSQL so they survive server restarts

## Product

- Enter a URL and start a crawl — the scraper discovers linked pages and processes each one
- Real-time crawl graph shows page nodes and their discovery/status
- Page inspector lets you preview individual scraped pages
- Manifest inspector shows the full structured JSON manifest of the crawl
- System logs panel streams live scraping events
- Completed crawls can be downloaded as self-contained ZIP archives

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- Always run `pnpm --filter @workspace/api-spec run codegen` after changing `openapi.yaml`
- Always run `pnpm --filter @workspace/db run push` after changing schema files
- The job worker loop starts automatically when the API server starts

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
