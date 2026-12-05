ALTER TABLE "session" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "session" CASCADE;--> statement-breakpoint
DROP INDEX "item_version_item_idx";--> statement-breakpoint
ALTER TABLE "provider_call" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "provider_call" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "upload_intent" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "verification" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "verification" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "auth_identity" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "auth_identity" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "design" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "design" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "image" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "email_status" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "email_status" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "item" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "item" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "item_version" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "render" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "render_draft" ALTER COLUMN "updatedAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "render_result" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
ALTER TABLE "region" ALTER COLUMN "createdAt" SET DEFAULT (now() at time zone 'UTC');--> statement-breakpoint
CREATE UNIQUE INDEX "item_version_item_number_key" ON "item_version" USING btree ("itemId","number");--> statement-breakpoint
CREATE INDEX "render_source_image_idx" ON "render" USING btree ("renderSourceImageId");--> statement-breakpoint
CREATE INDEX "render_draft_design_idx" ON "render_draft" USING btree ("designId");--> statement-breakpoint
CREATE INDEX "render_result_output_image_idx" ON "render_result" USING btree ("outputImageId");--> statement-breakpoint
CREATE INDEX "region_design_idx" ON "region" USING btree ("designId");