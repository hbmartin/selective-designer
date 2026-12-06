CREATE TABLE "manual_mask_reservation" (
	"uploadKey" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"imageId" text NOT NULL,
	"source" text NOT NULL,
	"label" text NOT NULL,
	"box" jsonb NOT NULL,
	"finalKey" text NOT NULL,
	"sha256" text NOT NULL,
	"byteLength" integer NOT NULL,
	"expiresAt" timestamp (3) NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "manual_mask_reservation_finalKey_unique" UNIQUE("finalKey")
);
