ALTER TABLE "batch_job" DROP CONSTRAINT "batch_job_error_kind_valid";--> statement-breakpoint
ALTER TABLE "batch_job" DROP CONSTRAINT "batch_job_api_has_no_bridge_state";--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_turn_id" text;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_attempt" smallint;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_entry_position" smallint;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "batch_job" ADD COLUMN "bridge_hop_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tier" ADD COLUMN "bridge_attempt_deadline_ms" integer DEFAULT 10800000 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "batch_job_turn_attempt_unique" ON "batch_job" USING btree ("bridge_turn_id","bridge_attempt") WHERE "batch_job"."bridge_turn_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "batch_job_turn_open_claim_unique" ON "batch_job" USING btree ("owner_user_id","bridge_turn_id") WHERE "batch_job"."bridge_turn_id" IS NOT NULL AND "batch_job"."bridge_closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "batch_job_bridge_deadline_idx" ON "batch_job" USING btree ("bridge_deadline_at") WHERE "batch_job"."origin" = 'bridge' AND "batch_job"."bridge_deadline_at" IS NOT NULL AND "batch_job"."status" NOT IN ('completed', 'failed', 'expired', 'cancelled');--> statement-breakpoint
CREATE INDEX "batch_job_bridge_hop_due_idx" ON "batch_job" USING btree ("bridge_hop_due_at") WHERE "batch_job"."bridge_hop_due_at" IS NOT NULL AND "batch_job"."bridge_closed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_error_kind_valid" CHECK ("batch_job"."error_kind" IS NULL OR "batch_job"."error_kind" IN ('auth', 'permission', 'rate_limit', 'unavailable', 'bad_request', 'unknown_model', 'insufficient_funds', 'content_policy', 'policy_block', 'upstream_rejected', 'oversized_response', 'credential', 'submit_lost', 'submit_unresolved', 'upstream_status_unknown', 'provider_missing', 'bridge_deadline'));--> statement-breakpoint
ALTER TABLE "batch_job" ADD CONSTRAINT "batch_job_api_has_no_bridge_state" CHECK ("batch_job"."origin" <> 'api' OR ("batch_job"."bridge_key" IS NULL AND "batch_job"."bridge_slot" IS NULL AND "batch_job"."requested_max_tokens" IS NULL AND "batch_job"."bridge_delivered_at" IS NULL AND "batch_job"."bridge_closed_at" IS NULL AND "batch_job"."bridge_echo_unverified" = false AND "batch_job"."bridge_turn_id" IS NULL AND "batch_job"."bridge_attempt" IS NULL AND "batch_job"."bridge_entry_position" IS NULL AND "batch_job"."bridge_deadline_at" IS NULL AND "batch_job"."bridge_hop_due_at" IS NULL));--> statement-breakpoint
ALTER TABLE "tier" ADD CONSTRAINT "tier_bridge_attempt_deadline_range" CHECK ("tier"."bridge_attempt_deadline_ms" BETWEEN 600000 AND 86400000);--> statement-breakpoint
-- add-bridge-fallback: hand-added data migration (drizzle-kit generates DDL only). Each bridged
-- row that predates the walk is its own single-attempt turn. Idempotent, small (bridged jobs
-- only) and it rewrites no other column; entry position, deadline and hop-due stay NULL.
UPDATE "batch_job" SET "bridge_turn_id" = "id", "bridge_attempt" = 1 WHERE "origin" = 'bridge' AND "bridge_turn_id" IS NULL;