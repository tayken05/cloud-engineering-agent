CREATE TABLE "creative_reference_heads" (
	"owner_id" varchar(128) NOT NULL,
	"source_id" varchar(128) NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "creative_head_pk" PRIMARY KEY("owner_id","source_id")
);
--> statement-breakpoint
ALTER TABLE "creative_reference_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "creative_reference_reviews" (
	"owner_id" varchar(128) NOT NULL,
	"source_id" varchar(128) NOT NULL,
	"revision" integer NOT NULL,
	"project" varchar(16) NOT NULL,
	"purpose" varchar(32) NOT NULL,
	"policy_revision" integer NOT NULL,
	"fingerprint" varchar(64) NOT NULL,
	"rights" varchar(32) NOT NULL,
	"effective_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"decision" varchar(16) NOT NULL,
	"observation" varchar(32),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "creative_review_pk" PRIMARY KEY("owner_id","source_id","revision"),
	CONSTRAINT "creative_review_decision" CHECK (
    ("creative_reference_reviews"."decision" = 'approved' AND "creative_reference_reviews"."observation" IS NOT NULL AND "creative_reference_reviews"."observation" IN
      ('delayed_reveal', 'visual_contrast', 'rhythm_shift', 'callback', 'quiet_ending'))
    OR ("creative_reference_reviews"."decision" IN ('pending', 'rejected', 'withdrawn') AND "creative_reference_reviews"."observation" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "creative_reference_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "creative_reference_revisions" (
	"owner_id" varchar(128) NOT NULL,
	"source_id" varchar(128) NOT NULL,
	"revision" integer NOT NULL,
	"project" varchar(16) NOT NULL,
	"purpose" varchar(32) NOT NULL,
	"policy_revision" integer NOT NULL,
	"fingerprint" varchar(64) NOT NULL,
	"rights" varchar(32) NOT NULL,
	"effective_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"text" varchar(4096),
	"reply" varchar(4096),
	"caption" varchar(4096),
	"ocr" varchar(4096),
	"metadata" varchar(4096),
	"suggestion" varchar(4096),
	"quarantined" boolean DEFAULT true NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "creative_revision_pk" PRIMARY KEY("owner_id","source_id","revision"),
	CONSTRAINT "creative_revision_binding" UNIQUE("owner_id","source_id","revision","project","purpose","policy_revision","fingerprint","rights","effective_at","expires_at"),
	CONSTRAINT "creative_revision_scope" CHECK (
    "creative_reference_revisions"."owner_id" ~ '^[a-zA-Z0-9_:-]+$' AND "creative_reference_revisions"."source_id" ~ '^[a-zA-Z0-9_:-]+$'
    AND "creative_reference_revisions"."project" = 'cloud-x' AND "creative_reference_revisions"."purpose" = 'creative-inspiration'
    AND "creative_reference_revisions"."policy_revision" > 0 AND "creative_reference_revisions"."revision" > 0 AND "creative_reference_revisions"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "creative_revision_grant" CHECK (
    "creative_reference_revisions"."rights" = 'observation-only' AND "creative_reference_revisions"."effective_at" > 0
    AND "creative_reference_revisions"."effective_at" < "creative_reference_revisions"."expires_at" AND "creative_reference_revisions"."expires_at" <= 8640000000000000),
	CONSTRAINT "creative_revision_material" CHECK (
    CASE WHEN "creative_reference_revisions"."revoked" OR "creative_reference_revisions"."deleted" THEN
      num_nonnulls("creative_reference_revisions"."text", "creative_reference_revisions"."reply", "creative_reference_revisions"."caption", "creative_reference_revisions"."ocr", "creative_reference_revisions"."metadata", "creative_reference_revisions"."suggestion") = 0
    ELSE
      num_nonnulls("creative_reference_revisions"."text", "creative_reference_revisions"."reply", "creative_reference_revisions"."caption", "creative_reference_revisions"."ocr") > 0
      AND char_length(concat("creative_reference_revisions"."text", "creative_reference_revisions"."reply", "creative_reference_revisions"."caption", "creative_reference_revisions"."ocr", "creative_reference_revisions"."metadata", "creative_reference_revisions"."suggestion")) <= 8192
    END),
	CONSTRAINT "creative_revision_text_nonblank" CHECK ("creative_reference_revisions"."text" IS NULL OR "creative_reference_revisions"."text" ~ '[^[:space:]]'),
	CONSTRAINT "creative_revision_reply_nonblank" CHECK ("creative_reference_revisions"."reply" IS NULL OR "creative_reference_revisions"."reply" ~ '[^[:space:]]'),
	CONSTRAINT "creative_revision_caption_nonblank" CHECK ("creative_reference_revisions"."caption" IS NULL OR "creative_reference_revisions"."caption" ~ '[^[:space:]]'),
	CONSTRAINT "creative_revision_ocr_nonblank" CHECK ("creative_reference_revisions"."ocr" IS NULL OR "creative_reference_revisions"."ocr" ~ '[^[:space:]]'),
	CONSTRAINT "creative_revision_metadata_nonblank" CHECK ("creative_reference_revisions"."metadata" IS NULL OR "creative_reference_revisions"."metadata" ~ '[^[:space:]]'),
	CONSTRAINT "creative_revision_suggestion_nonblank" CHECK ("creative_reference_revisions"."suggestion" IS NULL OR "creative_reference_revisions"."suggestion" ~ '[^[:space:]]')
);
--> statement-breakpoint
ALTER TABLE "creative_reference_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "creative_reference_heads" ADD CONSTRAINT "creative_head_revision_fk" FOREIGN KEY ("owner_id","source_id","revision") REFERENCES "public"."creative_reference_revisions"("owner_id","source_id","revision") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creative_reference_reviews" ADD CONSTRAINT "creative_review_binding_fk" FOREIGN KEY ("owner_id","source_id","revision","project","purpose","policy_revision","fingerprint","rights","effective_at","expires_at") REFERENCES "public"."creative_reference_revisions"("owner_id","source_id","revision","project","purpose","policy_revision","fingerprint","rights","effective_at","expires_at") ON DELETE restrict ON UPDATE no action;