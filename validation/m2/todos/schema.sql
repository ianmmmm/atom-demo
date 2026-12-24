BEGIN;
SELECT pg_advisory_xact_lock(281096);
CREATE SCHEMA IF NOT EXISTS a0p;
CREATE TABLE IF NOT EXISTS a0p.projects(
 id uuid PRIMARY KEY, owner_hash text UNIQUE NOT NULL,
 valid_until timestamptz NOT NULL DEFAULT now()+interval '30 days',
 revoked boolean NOT NULL DEFAULT false,
 revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 items jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(items)='array')
);
CREATE TABLE IF NOT EXISTS a0p.receipts(
 project uuid REFERENCES a0p.projects(id) ON DELETE CASCADE,
 op uuid NOT NULL, fingerprint text NOT NULL, revision integer NOT NULL,
 PRIMARY KEY(project,op)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='a0p_app') THEN
    CREATE ROLE a0p_app NOLOGIN;
  END IF;
  -- Role creators can have ADMIN without SET on PostgreSQL 16+.
  IF NOT pg_has_role(current_user,'a0p_app','SET') THEN
    EXECUTE format('GRANT a0p_app TO %I WITH SET TRUE, INHERIT FALSE',current_user);
  END IF;
END $$;
GRANT USAGE ON SCHEMA a0p TO a0p_app;
GRANT SELECT,INSERT,UPDATE(items,revision) ON a0p.projects TO a0p_app;
GRANT SELECT,INSERT ON a0p.receipts TO a0p_app;
COMMIT;
