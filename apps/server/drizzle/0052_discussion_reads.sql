CREATE TABLE "ticket_discussion_reads" (
	"project_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"last_read_at" timestamp with time zone NOT NULL,
	"last_read_comment_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_discussion_reads_ticket_id_user_id_pk" PRIMARY KEY("ticket_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "ticket_discussion_reads" ADD CONSTRAINT "ticket_discussion_reads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_discussion_reads" ADD CONSTRAINT "ticket_discussion_reads_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_discussion_reads" ADD CONSTRAINT "ticket_discussion_reads_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "discussion_read_user_project" ON "ticket_discussion_reads" USING btree ("user_id","project_id");--> statement-breakpoint
CREATE INDEX "comment_ticket_order" ON "comments" USING btree ("ticket_id","created_at","id");--> statement-breakpoint
CREATE INDEX "epic_comment_epic_order" ON "epic_comments" USING btree ("epic_id","created_at","id");