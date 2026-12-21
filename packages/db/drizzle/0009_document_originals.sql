CREATE TABLE "document_originals" (
	"project_id" uuid NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"content" "bytea" NOT NULL,
	CONSTRAINT "document_originals_project_id_sha256_pk" PRIMARY KEY("project_id","sha256"),
	CONSTRAINT "document_originals_digest_ck" CHECK (encode(sha256("document_originals"."content"), 'hex') = "document_originals"."sha256")
);
--> statement-breakpoint
ALTER TABLE "document_originals" ADD CONSTRAINT "document_originals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;