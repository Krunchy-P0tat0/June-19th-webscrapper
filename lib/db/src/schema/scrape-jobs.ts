import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
} from "drizzle-orm/pg-core";

export const scrapeJobsTable = pgTable("scrape_jobs", {
  jobId: text("job_id").primaryKey(),
  seedUrl: text("seed_url").notNull(),
  status: text("status").notNull().default("queued"),
  totalArticles: integer("total_articles").notNull().default(0),
  completedArticles: integer("completed_articles").notNull().default(0),
  includeImages: boolean("include_images").notNull().default(false),
  retryCount: integer("retry_count").notNull().default(0),
  maxRetries: integer("max_retries").notNull().default(3),
  errorMessage: text("error_message"),
  currentArticle: text("current_article"),
  zipPath: text("zip_path"),
  downloadUrl: text("download_url"),
  articlesJson: text("articles_json").notNull().default("[]"),
  claimedBy: text("claimed_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  claimedAt: timestamp("claimed_at"),
  completedAt: timestamp("completed_at"),
});

export const manifestSnapshotsTable = pgTable("manifest_snapshots", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => scrapeJobsTable.jobId, { onDelete: "cascade" }),
  manifestJson: text("manifest_json").notNull(),
  schemaVersion: text("schema_version").notNull().default("1.0"),
  renderSource: text("render_source"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type ScrapeJobRecord = typeof scrapeJobsTable.$inferSelect;
export type InsertScrapeJob = typeof scrapeJobsTable.$inferInsert;
