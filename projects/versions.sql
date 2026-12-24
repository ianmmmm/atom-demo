BEGIN;
SELECT pg_advisory_xact_lock(2811301);
CREATE SCHEMA IF NOT EXISTS b3;
CREATE TABLE IF NOT EXISTS b3.data (
  project uuid PRIMARY KEY REFERENCES b1.projects(id),
  family text NOT NULL CHECK (family IN ('book','todo')),
  revision integer NOT NULL DEFAULT 0,
  records jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(records)<=50)
);
CREATE TABLE IF NOT EXISTS b3.versions (
  project uuid NOT NULL REFERENCES b3.data(project),
  number integer NOT NULL CHECK(number BETWEEN 1 AND 64),
  snapshot uuid NOT NULL,
  restored integer,
  release text NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project,number),
  UNIQUE(project,snapshot),
  FOREIGN KEY(project,snapshot) REFERENCES b1.snapshots(project,id),
  FOREIGN KEY(project,restored) REFERENCES b3.versions(project,number)
);
CREATE TABLE IF NOT EXISTS b3.receipts (
  project uuid NOT NULL REFERENCES b3.data(project),
  operation uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(project,operation)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='atom_b3_app') THEN
    CREATE ROLE atom_b3_app NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user,'atom_b3_app','SET') THEN
    EXECUTE format('GRANT atom_b3_app TO %I WITH SET TRUE, INHERIT FALSE',current_user);
  END IF;
END $$;
GRANT atom_b1_app TO atom_b3_app;
GRANT USAGE ON SCHEMA b3 TO atom_b3_app;
GRANT SELECT,INSERT ON b3.versions,b3.receipts TO atom_b3_app;
GRANT SELECT,INSERT,UPDATE(revision,records) ON b3.data TO atom_b3_app;
COMMIT;
