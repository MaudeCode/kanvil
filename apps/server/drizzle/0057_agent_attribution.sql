ALTER TABLE "comments" ADD COLUMN "agent" text;--> statement-breakpoint
ALTER TABLE "epic_comments" ADD COLUMN "agent" text;--> statement-breakpoint
ALTER TABLE "evidence" ADD COLUMN "agent" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "created_by_agent" text;--> statement-breakpoint
-- Label existing history from the events that recorded it. Those events say a credential wrote it
-- but not which agent held it, so the label is the unnamed one. A repository connection's webhook
-- also acts through a credential and is no agent.
UPDATE comments SET agent = 'agent' FROM events
  WHERE events.ticket_id = comments.ticket_id AND events.type = 'comment.created'
    AND events.data->>'commentId' = comments.id::text
    AND events.data->'source'->>'kind' = 'credential'
    AND events.data->'source'->>'id' NOT LIKE 'repository:%';--> statement-breakpoint
UPDATE epic_comments SET agent = 'agent' FROM events
  WHERE events.type = 'epic.updated' AND events.data->>'change' = 'created'
    AND events.data->>'commentId' = epic_comments.id::text
    AND events.data->'source'->>'kind' = 'credential';--> statement-breakpoint
UPDATE evidence SET agent = 'agent' FROM events
  WHERE events.ticket_id = evidence.ticket_id AND events.type = 'evidence.added'
    AND events.data->>'evidenceId' = evidence.id::text
    AND events.data->'source'->>'kind' = 'credential';--> statement-breakpoint
UPDATE tickets SET created_by_agent = 'agent' FROM events
  WHERE events.ticket_id = tickets.id AND events.type = 'ticket.created'
    AND events.data->'source'->>'kind' = 'credential'
    AND events.data->'source'->>'id' NOT LIKE 'repository:%';
