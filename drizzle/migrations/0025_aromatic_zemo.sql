CREATE TABLE "manual_mask_cleanup_record" (
	"uploadKey" text PRIMARY KEY NOT NULL,
	"expiresAt" timestamp (3) NOT NULL,
	"finalKey" text,
	"state" text NOT NULL,
	CONSTRAINT "manual_mask_cleanup_record_finalKey_unique" UNIQUE("finalKey"),
	CONSTRAINT "manual_mask_cleanup_record_state" CHECK (("manual_mask_cleanup_record"."state" = 'staged' AND "manual_mask_cleanup_record"."finalKey" IS NULL) OR ("manual_mask_cleanup_record"."state" IN ('published', 'retired') AND "manual_mask_cleanup_record"."finalKey" IS NOT NULL))
);
