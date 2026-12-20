ALTER TABLE "projects" ALTER COLUMN "optimizer_provider" SET DEFAULT 'vllm_local';--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "target_provider" SET DEFAULT 'vllm_local';--> statement-breakpoint
UPDATE "projects" SET "optimizer_model" = NULL WHERE "optimizer_provider" <> 'vllm_local';--> statement-breakpoint
UPDATE "projects" SET "optimizer_provider" = 'vllm_local' WHERE "optimizer_provider" <> 'vllm_local';--> statement-breakpoint
UPDATE "projects" SET "target_provider" = 'vllm_local' WHERE "target_provider" <> 'vllm_local';
