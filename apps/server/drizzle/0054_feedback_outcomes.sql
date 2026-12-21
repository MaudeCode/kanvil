CREATE TABLE "feedback_outcomes" (
	"report_id" uuid PRIMARY KEY NOT NULL,
	"inbox_id" uuid NOT NULL,
	"destination_id" uuid NOT NULL,
	"disposition" text NOT NULL,
	"reason" text,
	"target_id" uuid,
	"relation_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "feedback_target" ON "feedback_outcomes" USING btree ("target_id");--> statement-breakpoint
CREATE INDEX "feedback_relation" ON "feedback_outcomes" USING btree ("relation_id");
--> statement-breakpoint
-- A single revision stream covers decisions, invalidations and canonical status
-- changes. Keep tombstones independent of ticket and relation cascade deletes.
CREATE FUNCTION revise_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  IF NEW.disposition = 'cleared' THEN
    NEW.target_id := NULL;
    NEW.relation_id := NULL;
    NEW.reason := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER feedback_revision BEFORE UPDATE ON feedback_outcomes
FOR EACH ROW EXECUTE FUNCTION revise_feedback();
--> statement-breakpoint
-- Apply at the row boundary so bulk changes, imports and moves cannot bypass
-- invalidation. Undoing a move or recreating a relation never revives a link.
CREATE FUNCTION invalidate_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'tickets' THEN
    IF TG_OP = 'DELETE' OR NEW.project_id <> OLD.project_id OR NEW.archived
       OR NEW.intake_credential_id IS DISTINCT FROM OLD.intake_credential_id THEN
      UPDATE feedback_outcomes SET disposition = 'cleared'
        WHERE disposition <> 'cleared' AND (report_id = OLD.id OR target_id = OLD.id);
    ELSIF NEW.status <> OLD.status THEN
      UPDATE feedback_outcomes SET disposition = CASE
          WHEN report_id = OLD.id THEN 'cleared' ELSE disposition END
        WHERE target_id = OLD.id OR (report_id = OLD.id AND disposition = 'closed'
          AND OLD.status IN ('done','cancelled') AND NEW.status NOT IN ('done','cancelled'));
    END IF;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared'
      WHERE disposition <> 'cleared' AND (inbox_id = OLD.id OR destination_id = OLD.id);
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared' WHERE relation_id = OLD.id;
  ELSIF NEW.type = 'duplicate' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared'
      WHERE target_id = NEW.source_id OR (report_id = NEW.source_id AND target_id IS NOT NULL);
  ELSIF NEW.type = 'related' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared'
      WHERE report_id IN (NEW.source_id, NEW.target_id) AND target_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER feedback_ticket AFTER DELETE OR UPDATE OF project_id, archived, status, intake_credential_id ON tickets
FOR EACH ROW EXECUTE FUNCTION invalidate_feedback();
--> statement-breakpoint
CREATE TRIGGER feedback_project AFTER UPDATE OF workspace_id, quarantined, archived_at, deleted_at ON projects
FOR EACH ROW WHEN (OLD.workspace_id <> NEW.workspace_id OR OLD.quarantined <> NEW.quarantined
  OR OLD.archived_at IS DISTINCT FROM NEW.archived_at OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
EXECUTE FUNCTION invalidate_feedback();
--> statement-breakpoint
CREATE TRIGGER feedback_relation_change AFTER INSERT OR DELETE ON ticket_relations
FOR EACH ROW EXECUTE FUNCTION invalidate_feedback();
