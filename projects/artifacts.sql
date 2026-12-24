BEGIN;
SELECT pg_advisory_xact_lock(2811302);
CREATE TABLE IF NOT EXISTS b3.artifacts (
  project uuid NOT NULL REFERENCES b1.projects(id),
  hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
  release text NOT NULL CHECK(release ~ '^[0-9a-f]{64}$'),
  bundle jsonb NOT NULL CHECK(bundle->>'inputHash'=hash AND bundle->>'release'=release),
  PRIMARY KEY(project,hash)
);
GRANT SELECT,INSERT ON b3.artifacts TO atom_b3_app;
COMMIT;
