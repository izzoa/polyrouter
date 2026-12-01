ALTER TABLE "batch_job" ADD COLUMN "cache_write_1h_basis" text;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "cache_write_1h_basis_url" text;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "cache_ttl" text;--> statement-breakpoint
ALTER TABLE "request_attempt" ADD COLUMN "cache_write_1h_basis" text;--> statement-breakpoint
ALTER TABLE "request_attempt" ADD COLUMN "cache_write_1h_basis_url" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "cache_write_1h_basis" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "cache_write_1h_basis_url" text;--> statement-breakpoint
ALTER TABLE "tier" ADD COLUMN "bridge_cache_ttl" text DEFAULT 'keep' NOT NULL;--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_cache_ttl_valid" CHECK ("batch_job"."cache_ttl" IS NULL OR "batch_job"."cache_ttl" IN ('5m', '1h'));--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_api_has_no_cache_ttl" CHECK ("batch_job"."origin" <> 'api' OR "batch_job"."cache_ttl" IS NULL);--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_cache_write_1h_basis_valid" CHECK (("batch_job"."cache_write_1h_basis" IS NULL AND "batch_job"."cache_write_1h_basis_url" IS NULL) OR ("batch_job"."cache_write_1h_basis" IS NOT NULL AND "batch_job"."cache_write_1h_basis" IN ('documented_rule') AND "batch_job"."cache_write_1h_basis_url" IS NOT NULL AND "batch_job"."cache_write_1h_price_snapshot" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "tier" ADD CONSTRAINT "tier_bridge_cache_ttl_valid" CHECK ("tier"."bridge_cache_ttl" IN ('keep', '1h'));--> statement-breakpoint
ALTER TABLE "tier" ADD CONSTRAINT "tier_default_never_cache_ttl" CHECK ("tier"."key" <> 'default' OR "tier"."bridge_cache_ttl" = 'keep');