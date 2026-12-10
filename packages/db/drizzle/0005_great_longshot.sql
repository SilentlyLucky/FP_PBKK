ALTER TYPE "public"."provider_id" ADD VALUE 'openai_api' BEFORE 'codex_app_server';--> statement-breakpoint
ALTER TYPE "public"."provider_id" ADD VALUE 'anthropic_api' BEFORE 'codex_app_server';--> statement-breakpoint
ALTER TYPE "public"."provider_id" ADD VALUE 'gemini_api' BEFORE 'codex_app_server';--> statement-breakpoint
ALTER TYPE "public"."provider_id" ADD VALUE 'deepseek_api' BEFORE 'codex_app_server';--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "optimizer_provider" "provider_id" DEFAULT 'campus_gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "optimizer_model" varchar(200);
