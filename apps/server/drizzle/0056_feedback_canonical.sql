-- The ticket that stands in for `origin` after every merge: follow `duplicate` relations to the
-- ticket that duplicates nothing. NULL when the chain forks, loops, leaves the destination project,
-- or ends at an archived or intake ticket.
CREATE FUNCTION canonical_ticket(origin uuid, destination uuid) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE
  step uuid := origin;
  seen uuid[] := '{}';
  onward uuid[];
BEGIN
  LOOP
    IF step = ANY(seen) OR NOT EXISTS (
      SELECT 1 FROM tickets WHERE id = step AND project_id = destination
    ) THEN
      RETURN NULL;
    END IF;
    seen := seen || step;
    SELECT array_agg(target_id) INTO onward FROM ticket_relations
      WHERE source_id = step AND type = 'duplicate';
    EXIT WHEN onward IS NULL;
    IF cardinality(onward) > 1 THEN
      RETURN NULL;
    END IF;
    step := onward[1];
  END LOOP;
  RETURN (SELECT id FROM tickets
    WHERE id = step AND NOT archived AND intake_credential_id IS NULL);
END $$;
--> statement-breakpoint
-- Recompute every outcome whose chain passes through `changed`. Each one starts again from the far
-- end of the report's own relation, so removing a merge moves it back. Cleared outcomes have no
-- relation and stay cleared; an unchanged target keeps its revision.
CREATE FUNCTION follow_feedback(changed uuid) RETURNS void LANGUAGE sql AS $$
  WITH RECURSIVE upstream(id) AS (
    SELECT changed
    UNION
    SELECT r.source_id FROM ticket_relations r JOIN upstream u ON r.target_id = u.id
      WHERE r.type = 'duplicate'
  ), resolved AS (
    SELECT f.report_id, canonical_ticket(u.id, f.destination_id) AS target_id
    FROM upstream u
    JOIN ticket_relations r ON u.id IN (r.source_id, r.target_id)
    JOIN feedback_outcomes f ON f.relation_id = r.id AND f.report_id <> u.id
  )
  UPDATE feedback_outcomes f SET target_id = resolved.target_id,
    disposition = CASE WHEN resolved.target_id IS NULL THEN 'cleared' ELSE f.disposition END
  FROM resolved
  WHERE f.report_id = resolved.report_id AND f.target_id IS DISTINCT FROM resolved.target_id;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invalidate_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'tickets' THEN
    IF TG_OP = 'DELETE' THEN
      -- The cascade also deletes this ticket's relations, and each of those settles the outcomes
      -- that reached it: back along a merge, or cleared with the report's own relation.
      UPDATE feedback_outcomes SET disposition = 'cleared'
        WHERE disposition <> 'cleared' AND report_id = OLD.id;
    ELSIF NEW.project_id <> OLD.project_id OR NEW.archived
       OR NEW.intake_credential_id IS DISTINCT FROM OLD.intake_credential_id THEN
      UPDATE feedback_outcomes SET disposition = 'cleared'
        WHERE disposition <> 'cleared' AND (report_id = OLD.id OR target_id = OLD.id);
      -- A merged ticket that moves away breaks the chain it sits in.
      PERFORM follow_feedback(OLD.id);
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
    IF OLD.type = 'duplicate' THEN
      PERFORM follow_feedback(OLD.source_id);
    END IF;
  ELSIF NEW.type = 'duplicate' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared'
      WHERE report_id = NEW.source_id AND target_id IS NOT NULL;
    PERFORM follow_feedback(NEW.source_id);
  ELSIF NEW.type = 'related' THEN
    UPDATE feedback_outcomes SET disposition = 'cleared'
      WHERE report_id IN (NEW.source_id, NEW.target_id) AND target_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
