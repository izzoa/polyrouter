ALTER TABLE "agent" ADD COLUMN "bridge_ready" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "origin" text DEFAULT 'api' NOT NULL;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_key" text;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_slot" smallint;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "requested_max_tokens" integer;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_echo_unverified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tier" ADD COLUMN "interactive_mode" text DEFAULT 'refuse' NOT NULL;--> statement-breakpoint
ALTER TABLE "tier" ADD COLUMN "bridge_drain_until" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "batch_job_bridge_claim_unique" ON "batch_job" USING btree ("owner_user_id","agent_id","bridge_key","bridge_slot") WHERE "batch_job"."bridge_key" IS NOT NULL AND "batch_job"."bridge_closed_at" IS NULL AND "batch_job"."status" IN ('submitting', 'submission_unknown', 'validating', 'in_progress', 'finalizing', 'cancelling');--> statement-breakpoint
CREATE INDEX "batch_job_bridge_lookup_idx" ON "batch_job" USING btree ("owner_user_id","agent_id","bridge_key","submitted_at" DESC NULLS FIRST) WHERE "batch_job"."bridge_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "batch_job_bridge_open_idx" ON "batch_job" USING btree ("owner_user_id","agent_id") WHERE "batch_job"."origin" = 'bridge' AND "batch_job"."status" NOT IN ('completed', 'failed', 'expired', 'cancelled');--> statement-breakpoint
CREATE INDEX "batch_job_bridge_lane_idx" ON "batch_job" USING btree ("last_polled_at" NULLS FIRST) WHERE "batch_job"."origin" = 'bridge' AND "batch_job"."status" NOT IN ('completed', 'failed', 'expired', 'cancelled');--> statement-breakpoint
CREATE INDEX "batch_job_bridge_erasure_idx" ON "batch_job" USING btree ("terminal_at") WHERE "batch_job"."bridge_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "batch_job_upstream_batch_idx" ON "batch_job" USING btree ("upstream_batch_id") WHERE "batch_job"."upstream_batch_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_origin_valid" CHECK ("batch_job"."origin" IN ('api', 'bridge'));--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_api_has_no_bridge_state" CHECK ("batch_job"."origin" <> 'api' OR ("batch_job"."bridge_key" IS NULL AND "batch_job"."bridge_slot" IS NULL AND "batch_job"."requested_max_tokens" IS NULL AND "batch_job"."bridge_delivered_at" IS NULL AND "batch_job"."bridge_closed_at" IS NULL AND "batch_job"."bridge_echo_unverified" = false));--> statement-breakpoint
ALTER TABLE "tier" ADD CONSTRAINT "tier_interactive_mode_valid" CHECK ("tier"."interactive_mode" IN ('refuse', 'bridge'));--> statement-breakpoint
ALTER TABLE "tier" ADD CONSTRAINT "tier_default_never_bridged" CHECK ("tier"."key" <> 'default' OR "tier"."interactive_mode" = 'refuse');