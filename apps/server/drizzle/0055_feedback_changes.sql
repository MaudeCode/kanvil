ALTER TABLE "feedback_outcomes" ADD COLUMN "changed" bigint;--> statement-breakpoint
CREATE INDEX "feedback_changes" ON "feedback_outcomes" USING btree ("inbox_id","destination_id","changed");
--> statement-breakpoint
-- Stamping the change order is not itself a change of outcome.
CREATE OR REPLACE FUNCTION revise_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.changed IS DISTINCT FROM OLD.changed THEN
    RETURN NEW;
  END IF;
  NEW.revision := OLD.revision + 1;
  IF NEW.disposition = 'cleared' THEN
    NEW.target_id := NULL;
    NEW.relation_id := NULL;
    NEW.reason := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE SEQUENCE feedback_change;
--> statement-breakpoint
WITH ordered AS (
  SELECT report_id, row_number() OVER (ORDER BY report_id) AS position FROM feedback_outcomes
)
UPDATE feedback_outcomes SET changed = ordered.position
  FROM ordered WHERE ordered.report_id = feedback_outcomes.report_id;
--> statement-breakpoint
SELECT setval('feedback_change', (SELECT count(*) + 1 FROM feedback_outcomes), false);
--> statement-breakpoint
-- Every write path reaches this table, including the invalidation triggers, so the stamp
-- covers decisions, tombstones and target status. It runs at commit under a lock held until
-- commit ends: a reader that sees one stamp has seen every lower one.
CREATE FUNCTION stamp_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(3, 0);
  UPDATE feedback_outcomes SET changed = nextval('feedback_change')
    WHERE report_id = NEW.report_id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER feedback_inserted AFTER INSERT ON feedback_outcomes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stamp_feedback();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER feedback_updated AFTER UPDATE ON feedback_outcomes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.changed IS NOT DISTINCT FROM NEW.changed) EXECUTE FUNCTION stamp_feedback();
