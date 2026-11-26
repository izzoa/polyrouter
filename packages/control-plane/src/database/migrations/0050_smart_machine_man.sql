ALTER TABLE "batch_job" ADD COLUMN "cache_write_1h_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "model_price" ADD COLUMN "cache_write_1h_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "model_price" ADD COLUMN "batch_cache_read_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "model_price" ADD COLUMN "batch_cache_write_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "model_price" ADD COLUMN "batch_cache_write_1h_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "model" ADD COLUMN "listed_cache_read_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "model" ADD COLUMN "listed_cache_write_price_per_1m" double precision;--> statement-breakpoint
ALTER TABLE "request_attempt" ADD COLUMN "cache_write_1h_tokens" integer;--> statement-breakpoint
ALTER TABLE "request_attempt" ADD COLUMN "cache_write_1h_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "cache_write_1h_tokens" integer;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "cache_write_1h_price_snapshot" double precision;--> statement-breakpoint
ALTER TABLE "model_price" ADD CONSTRAINT "model_price_cache_rates_nonneg" CHECK (("model_price"."cache_write_1h_price_per_1m" IS NULL OR "model_price"."cache_write_1h_price_per_1m" >= 0)
        AND ("model_price"."batch_cache_read_price_per_1m" IS NULL OR "model_price"."batch_cache_read_price_per_1m" >= 0)
        AND ("model_price"."batch_cache_write_price_per_1m" IS NULL OR "model_price"."batch_cache_write_price_per_1m" >= 0)
        AND ("model_price"."batch_cache_write_1h_price_per_1m" IS NULL OR "model_price"."batch_cache_write_1h_price_per_1m" >= 0));--> statement-breakpoint
ALTER TABLE "model_price" ADD CONSTRAINT "model_price_batch_cache_requires_pair" CHECK ("model_price"."batch_input_price_per_1m" IS NOT NULL
        OR ("model_price"."batch_cache_read_price_per_1m" IS NULL
          AND "model_price"."batch_cache_write_price_per_1m" IS NULL
          AND "model_price"."batch_cache_write_1h_price_per_1m" IS NULL));