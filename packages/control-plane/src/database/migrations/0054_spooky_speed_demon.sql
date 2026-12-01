ALTER TABLE "batch_job" ADD COLUMN "sync_input_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_output_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_cache_read_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_cache_write_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_cache_write_1h_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_price_source" text;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "sync_equivalent_micros" bigint;--> statement-breakpoint
CREATE INDEX "batch_job_owner_terminal_submitted_idx" ON "batch_job" USING btree ("owner_user_id",("status" IN ('completed', 'failed', 'expired', 'cancelled')),"submitted_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_sync_price_pair" CHECK (("batch_job"."sync_input_price_snapshot" IS NULL) = ("batch_job"."sync_output_price_snapshot" IS NULL) AND ("batch_job"."sync_input_price_snapshot" IS NULL) = ("batch_job"."sync_price_source" IS NULL));--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_sync_price_source_valid" CHECK ("batch_job"."sync_price_source" IS NULL OR "batch_job"."sync_price_source" IN ('bundled', 'refresh', 'manual', 'native_family', 'listed', 'model', 'local'));--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_sync_equivalent_nonneg" CHECK ("batch_job"."sync_equivalent_micros" IS NULL OR "batch_job"."sync_equivalent_micros" >= 0);