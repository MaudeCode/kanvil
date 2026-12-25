CREATE TABLE "ticket_epics" (
	"ticket_id" uuid NOT NULL,
	"epic_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_epics_ticket_id_epic_id_pk" PRIMARY KEY("ticket_id","epic_id")
);
--> statement-breakpoint
INSERT INTO "ticket_epics" ("ticket_id", "epic_id")
  SELECT "id", "epic_id" FROM "tickets" WHERE "epic_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "tickets" DROP CONSTRAINT "tickets_epic_id_epics_id_fk";
--> statement-breakpoint
DROP INDEX "ticket_epic";--> statement-breakpoint
ALTER TABLE "ticket_epics" ADD CONSTRAINT "ticket_epics_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_epics" ADD CONSTRAINT "ticket_epics_epic_id_epics_id_fk" FOREIGN KEY ("epic_id") REFERENCES "public"."epics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_epic_epic" ON "ticket_epics" USING btree ("epic_id","ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_epic_ticket_order" ON "ticket_epics" USING btree ("ticket_id","created_at","epic_id");--> statement-breakpoint
ALTER TABLE "tickets" DROP COLUMN "epic_id";