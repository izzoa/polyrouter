ALTER TABLE "agent" ADD COLUMN "max_requests_per_minute" integer;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "max_concurrent" integer;--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_max_requests_per_minute_range" CHECK ("agent"."max_requests_per_minute" IS NULL OR "agent"."max_requests_per_minute" BETWEEN 1 AND 100000);--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_max_concurrent_range" CHECK ("agent"."max_concurrent" IS NULL OR "agent"."max_concurrent" BETWEEN 1 AND 100000);