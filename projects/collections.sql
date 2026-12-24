BEGIN;
SELECT pg_advisory_xact_lock(2811303);
CREATE SCHEMA IF NOT EXISTS b33;
CREATE TABLE IF NOT EXISTS b33.data (
  project uuid PRIMARY KEY REFERENCES b1.projects(id),
  family text NOT NULL CHECK (family='collection'),
  registry jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(registry)='object'),
  revision integer NOT NULL DEFAULT 0,
  records jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(records)<=50)
);
CREATE TABLE IF NOT EXISTS b33.versions (
  project uuid NOT NULL REFERENCES b33.data(project),
  number integer NOT NULL CHECK(number BETWEEN 1 AND 64),
  snapshot uuid NOT NULL,
  restored integer,
  release text NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project,number),
  UNIQUE(project,snapshot),
  FOREIGN KEY(project,snapshot) REFERENCES b1.snapshots(project,id),
  FOREIGN KEY(project,restored) REFERENCES b33.versions(project,number)
);
CREATE TABLE IF NOT EXISTS b33.receipts (
  project uuid NOT NULL REFERENCES b33.data(project),
  operation uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(project,operation)
);
CREATE TABLE IF NOT EXISTS b33.artifacts (
  project uuid NOT NULL REFERENCES b1.projects(id),
  hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
  release text NOT NULL CHECK(release ~ '^[0-9a-f]{64}$'),
  bundle jsonb NOT NULL CHECK(bundle->>'inputHash'=hash AND bundle->>'release'=release),
  PRIMARY KEY(project,hash)
);
GRANT USAGE ON SCHEMA b33 TO atom_b3_app;
GRANT SELECT,INSERT ON b33.versions,b33.receipts,b33.artifacts TO atom_b3_app;
GRANT SELECT,INSERT,UPDATE(registry,revision,records) ON b33.data TO atom_b3_app;
COMMIT;
