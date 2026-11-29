ALTER TYPE "public"."session_event_kind" ADD VALUE 'investigate';--> statement-breakpoint
CREATE TABLE "play_investigations" (
	"play_session_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"asked_by" uuid NOT NULL,
	"character_id" uuid,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "play_investigations_play_session_id_record_id_pk" PRIMARY KEY("play_session_id","record_id")
);
--> statement-breakpoint
ALTER TABLE "records" ADD COLUMN "details_shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "play_investigations" ADD CONSTRAINT "play_investigations_play_session_id_play_sessions_id_fk" FOREIGN KEY ("play_session_id") REFERENCES "public"."play_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_investigations" ADD CONSTRAINT "play_investigations_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_investigations" ADD CONSTRAINT "play_investigations_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_investigations" ADD CONSTRAINT "play_investigations_asked_by_users_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_investigations" ADD CONSTRAINT "play_investigations_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "play_investigations_record_id_idx" ON "play_investigations" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "play_investigations_campaign_id_idx" ON "play_investigations" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "play_investigations_asked_by_idx" ON "play_investigations" USING btree ("asked_by");--> statement-breakpoint
CREATE INDEX "play_investigations_character_id_idx" ON "play_investigations" USING btree ("character_id");