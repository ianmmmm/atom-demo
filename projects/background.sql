BEGIN;
SELECT pg_advisory_xact_lock(2811304);
CREATE SCHEMA IF NOT EXISTS b34;
CREATE TABLE IF NOT EXISTS b34.data (
  project uuid PRIMARY KEY REFERENCES b1.projects(id),
  family text NOT NULL CHECK (family='browser'),
  revision integer NOT NULL DEFAULT 0,
  records jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(records)<=50)
);
CREATE TABLE IF NOT EXISTS b34.versions (
  project uuid NOT NULL REFERENCES b34.data(project),
  number integer NOT NULL CHECK(number BETWEEN 1 AND 64),
  snapshot uuid NOT NULL,
  restored integer,
  release text NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project,number),
  UNIQUE(project,snapshot),
  FOREIGN KEY(project,snapshot) REFERENCES b1.snapshots(project,id),
  FOREIGN KEY(project,restored) REFERENCES b34.versions(project,number)
);
CREATE TABLE IF NOT EXISTS b34.receipts (
  project uuid NOT NULL REFERENCES b34.data(project),
  operation uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(project,operation)
);
CREATE TABLE IF NOT EXISTS b34.artifacts (
  project uuid NOT NULL REFERENCES b1.projects(id),
  hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
  release text NOT NULL CHECK(release ~ '^[0-9a-f]{64}$'),
  bundle jsonb NOT NULL CHECK(bundle->>'inputHash'=hash AND bundle->>'release'=release),
  PRIMARY KEY(project,hash)
);
GRANT USAGE ON SCHEMA b34 TO atom_b3_app;
GRANT SELECT,INSERT ON b34.versions,b34.receipts,b34.artifacts TO atom_b3_app;
GRANT SELECT,INSERT ON b34.data TO atom_b3_app;
CREATE TABLE IF NOT EXISTS b34.jobs (
  run uuid PRIMARY KEY REFERENCES b1.runs(id),
  worker uuid,
  lease timestamptz,
  phase text NOT NULL DEFAULT 'queued',
  turn smallint NOT NULL DEFAULT 0 CHECK(turn BETWEEN 0 AND 8),
  inflight boolean NOT NULL DEFAULT false,
  replies jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(replies)<=8)
);
GRANT SELECT,INSERT,UPDATE ON b34.jobs TO atom_b3_app;
COMMIT;
