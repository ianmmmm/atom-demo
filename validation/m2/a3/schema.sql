BEGIN;
SELECT pg_advisory_xact_lock(281103);
CREATE SCHEMA IF NOT EXISTS a3;
CREATE TABLE IF NOT EXISTS a3.releases (
  id text PRIMARY KEY, manifest jsonb NOT NULL, package bytea NOT NULL CHECK(octet_length(package) BETWEEN 1 AND 1048576),
  build uuid NOT NULL, created timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS a3.projects (
  id uuid PRIMARY KEY, owner_hash text UNIQUE NOT NULL,
  release text NOT NULL REFERENCES a3.releases(id), valid_until timestamptz NOT NULL DEFAULT now()+interval '30 days',
  revision integer NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 200),
  items jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(items)='array' AND jsonb_array_length(items)<=40)
);
CREATE TABLE IF NOT EXISTS a3.receipts (
  project uuid REFERENCES a3.projects(id), operation uuid NOT NULL, fingerprint text NOT NULL, revision integer NOT NULL,
  PRIMARY KEY(project,operation)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='a3_app') THEN
    CREATE ROLE a3_app NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user,'a3_app','SET') THEN
    EXECUTE format('GRANT a3_app TO %I WITH SET TRUE, INHERIT FALSE',current_user);
  END IF;
END $$;
GRANT USAGE ON SCHEMA a3 TO a3_app;
GRANT SELECT ON a3.releases TO a3_app;
GRANT SELECT,INSERT,UPDATE(items,revision) ON a3.projects TO a3_app;
GRANT SELECT,INSERT ON a3.receipts TO a3_app;
COMMIT;
