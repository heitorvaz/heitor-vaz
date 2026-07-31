CREATE TABLE "events_raw" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"external_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"agent_key" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload_ref" text,
	"signature_ok" boolean DEFAULT false NOT NULL,
	"processed_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "ingest_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"hmac_secret_ref" text,
	"scopes" text[] DEFAULT ARRAY['events:write']::text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "events_raw" ADD CONSTRAINT "events_raw_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events_raw" ADD CONSTRAINT "events_raw_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_keys" ADD CONSTRAINT "ingest_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_keys" ADD CONSTRAINT "ingest_keys_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_keys" ADD CONSTRAINT "ingest_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "events_raw_connection_event_key" ON "events_raw" USING btree ("connection_id","external_event_id");--> statement-breakpoint
CREATE INDEX "events_raw_tenant_received_idx" ON "events_raw" USING btree ("tenant_id","received_at");--> statement-breakpoint
CREATE INDEX "events_raw_unprocessed_idx" ON "events_raw" USING btree ("received_at") WHERE "events_raw"."processed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "ingest_keys_prefix_key" ON "ingest_keys" USING btree ("key_prefix");--> statement-breakpoint
CREATE INDEX "ingest_keys_tenant_idx" ON "ingest_keys" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ingest_keys_connection_idx" ON "ingest_keys" USING btree ("connection_id");