ALTER TABLE "deliveries" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "leased_by" text;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "leased_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "delivery_unfinished_available" ON "deliveries" USING btree ("available_at","created_at","id") WHERE "deliveries"."finished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "delivery_active_lease" ON "deliveries" USING btree ("leased_until") WHERE "deliveries"."finished_at" IS NULL AND "deliveries"."leased_until" IS NOT NULL;