BEGIN;
SELECT pg_advisory_xact_lock(281105);
CREATE SCHEMA IF NOT EXISTS a4;
CREATE TABLE IF NOT EXISTS a4.projects(
 project uuid PRIMARY KEY, owner uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 release text NOT NULL, revision integer NOT NULL DEFAULT 0, items jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS a4.sessions(
 id uuid PRIMARY KEY, project uuid NOT NULL REFERENCES a4.projects(project) ON DELETE CASCADE,
 actor uuid NOT NULL, mode text NOT NULL CHECK(mode IN ('current','read','history','trial')),
 version integer NOT NULL, release text NOT NULL, revision integer NOT NULL DEFAULT 0,
 items jsonb NOT NULL, expires timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
 closed boolean NOT NULL DEFAULT false
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='a4_app') THEN
    CREATE ROLE a4_app NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user,'a4_app','SET') THEN
    EXECUTE format('GRANT a4_app TO %I WITH SET TRUE, INHERIT FALSE',current_user);
  END IF;
END $$;
GRANT USAGE ON SCHEMA a4 TO a4_app;
GRANT SELECT,INSERT,UPDATE(version,revision,items) ON a4.projects TO a4_app;
GRANT SELECT,INSERT,UPDATE(revision,items,closed) ON a4.sessions TO a4_app;
COMMIT;
