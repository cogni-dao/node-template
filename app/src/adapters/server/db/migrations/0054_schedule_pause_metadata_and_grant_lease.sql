ALTER TABLE "schedules" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "paused_by" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "paused_reason" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_paused_by_users_id_fk" FOREIGN KEY ("paused_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "execution_grants" SET "expires_at" = "created_at" + interval '30 days' WHERE "expires_at" IS NULL AND "revoked_at" IS NULL AND "user_id" <> '00000000-0000-4000-a000-000000000001';