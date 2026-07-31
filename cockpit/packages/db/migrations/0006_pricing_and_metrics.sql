CREATE TABLE "agent_metrics_daily" (
	"tenant_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"day" date NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"runs_success" integer DEFAULT 0 NOT NULL,
	"runs_error" integer DEFAULT 0 NOT NULL,
	"tokens_in" bigint DEFAULT 0 NOT NULL,
	"tokens_out" bigint DEFAULT 0 NOT NULL,
	"cost_usd" numeric(14, 6),
	"cost_brl" numeric(14, 6),
	"p50_ms" integer,
	"p95_ms" integer,
	CONSTRAINT "agent_metrics_daily_tenant_id_agent_id_day_pk" PRIMARY KEY("tenant_id","agent_id","day")
);
--> statement-breakpoint
CREATE TABLE "fx_rates" (
	"date" date NOT NULL,
	"base" "citext" NOT NULL,
	"quote" "citext" NOT NULL,
	"rate" numeric(14, 6) NOT NULL,
	CONSTRAINT "fx_rates_base_quote_date_pk" PRIMARY KEY("base","quote","date"),
	CONSTRAINT "fx_rates_rate_positive" CHECK ("fx_rates"."rate" > 0)
);
--> statement-breakpoint
CREATE TABLE "model_pricing" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" "citext" NOT NULL,
	"model" "citext" NOT NULL,
	"effective_from" date NOT NULL,
	"effective_to" date,
	"input_per_1m" numeric(14, 6) NOT NULL,
	"output_per_1m" numeric(14, 6) NOT NULL,
	"cached_input_per_1m" numeric(14, 6),
	"currency" "citext" DEFAULT 'USD' NOT NULL,
	CONSTRAINT "model_pricing_period_valid" CHECK ("model_pricing"."effective_to" is null or "model_pricing"."effective_to" > "model_pricing"."effective_from"),
	CONSTRAINT "model_pricing_rates_non_negative" CHECK ("model_pricing"."input_per_1m" >= 0
        and "model_pricing"."output_per_1m" >= 0
        and ("model_pricing"."cached_input_per_1m" is null or "model_pricing"."cached_input_per_1m" >= 0))
);
--> statement-breakpoint
ALTER TABLE "agent_metrics_daily" ADD CONSTRAINT "agent_metrics_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_metrics_daily" ADD CONSTRAINT "agent_metrics_daily_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_metrics_daily_tenant_day_idx" ON "agent_metrics_daily" USING btree ("tenant_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "model_pricing_provider_model_from_key" ON "model_pricing" USING btree ("provider","model","effective_from");