BEGIN;
SELECT pg_advisory_xact_lock(2811041);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='atom_b1_app') THEN
    CREATE ROLE atom_b1_app NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user,'atom_b1_app','SET') THEN
    EXECUTE format('GRANT atom_b1_app TO %I WITH SET TRUE, INHERIT FALSE',current_user);
  END IF;
END $$;
GRANT USAGE ON SCHEMA b1 TO atom_b1_app;
GRANT SELECT,INSERT,UPDATE(expires) ON b1.owners TO atom_b1_app;
GRANT SELECT,INSERT,UPDATE(revision,latest,seq,updated) ON b1.projects TO atom_b1_app;
GRANT SELECT,INSERT,UPDATE(state,used,question,deadline) ON b1.runs TO atom_b1_app;
GRANT SELECT,INSERT ON b1.events,b1.snapshots,b1.blobs TO atom_b1_app;
COMMIT;
