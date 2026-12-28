CREATE TABLE "agent_stops" (
	"user_id" text PRIMARY KEY NOT NULL,
	"stopped_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped_by" text NOT NULL,
	"reason" text NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" text,
	CONSTRAINT "agent_stops_lift_is_paired" CHECK (("agent_stops"."lifted_at" IS NULL) = ("agent_stops"."lifted_by" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "agent_stops" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_credentials" DROP CONSTRAINT "agent_credentials_created_from_canonical";--> statement-breakpoint
ALTER TABLE "agent_stops" ADD CONSTRAINT "agent_stops_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_stops" ADD CONSTRAINT "agent_stops_stopped_by_users_id_fk" FOREIGN KEY ("stopped_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_stops" ADD CONSTRAINT "agent_stops_lifted_by_users_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_created_from_canonical" CHECK ("agent_credentials"."created_from" IN ('register','spawn_grant','rotation','key_upgrade','binding_recovery','recovery_grant'));--> statement-breakpoint
-- agent_stops has NO policy: ENABLE + FORCE = deny-all for the app role. Only the BYPASSRLS service role reads or writes it.
ALTER TABLE "agent_stops" FORCE ROW LEVEL SECURITY;