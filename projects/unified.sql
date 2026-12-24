BEGIN;
SELECT pg_advisory_xact_lock(2811305);
CREATE SCHEMA IF NOT EXISTS b35;
CREATE TABLE IF NOT EXISTS b35.data (
  project uuid PRIMARY KEY REFERENCES b1.projects(id),
  family text NOT NULL CHECK (family IN ('browser','collection')),
  registry jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(registry)='object'),
  revision integer NOT NULL DEFAULT 0,
  records jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(records)<=50)
);
-- Mutable draft rows live outside the adopted data. Advancing the version starts a new workspace.
CREATE TABLE IF NOT EXISTS b35.draft_data (
  project uuid NOT NULL REFERENCES b35.data(project),
  head integer NOT NULL CHECK(head BETWEEN 0 AND 64),
  revision integer NOT NULL CHECK(revision BETWEEN 1 AND 1000),
  baseline jsonb NOT NULL CHECK(jsonb_array_length(baseline)<=50),
  records jsonb NOT NULL CHECK(jsonb_array_length(records)<=50),
  PRIMARY KEY(project,head)
);
GRANT SELECT,INSERT,UPDATE(revision,baseline,records) ON b35.draft_data TO atom_b3_app;
CREATE TABLE IF NOT EXISTS b35.versions (
  project uuid NOT NULL REFERENCES b35.data(project),
  number integer NOT NULL CHECK(number BETWEEN 1 AND 64),
  snapshot uuid NOT NULL,
  restored integer,
  release text NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project,number),
  UNIQUE(project,snapshot),
  FOREIGN KEY(project,snapshot) REFERENCES b1.snapshots(project,id),
  FOREIGN KEY(project,restored) REFERENCES b35.versions(project,number)
);
CREATE TABLE IF NOT EXISTS b35.receipts (
  project uuid NOT NULL REFERENCES b35.data(project),
  operation uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(project,operation)
);
CREATE TABLE IF NOT EXISTS b35.artifacts (
  project uuid NOT NULL REFERENCES b1.projects(id),
  hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
  release text NOT NULL CHECK(release ~ '^[0-9a-f]{64}$'),
  bundle jsonb NOT NULL CHECK(bundle->>'inputHash'=hash AND bundle->>'release'=release),
  PRIMARY KEY(project,hash)
);
GRANT USAGE ON SCHEMA b35 TO atom_b3_app;
GRANT SELECT,INSERT ON b35.versions,b35.receipts,b35.artifacts TO atom_b3_app;
GRANT SELECT,INSERT,UPDATE(registry,revision,records) ON b35.data TO atom_b3_app;
CREATE TABLE IF NOT EXISTS b35.jobs (
  run uuid PRIMARY KEY REFERENCES b1.runs(id),
  worker uuid,
  lease timestamptz,
  phase text NOT NULL DEFAULT 'queued',
  turn smallint NOT NULL DEFAULT 0 CHECK(turn BETWEEN 0 AND 8),
  inflight boolean NOT NULL DEFAULT false,
  replies jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_array_length(replies)<=8)
);
ALTER TABLE b35.jobs ADD COLUMN IF NOT EXISTS profile text
  CHECK(profile IN ('static-js-v1','react-ts-v1','atom-react-node-v1'));
GRANT SELECT,INSERT,UPDATE ON b35.jobs TO atom_b3_app;
CREATE TABLE IF NOT EXISTS b35.targets (
  project uuid PRIMARY KEY REFERENCES b1.projects(id),
  target text NOT NULL
);
ALTER TABLE b35.targets DROP CONSTRAINT IF EXISTS targets_target_check;
ALTER TABLE b35.targets ADD CONSTRAINT targets_target_check CHECK(target IN ('auto','browser','fullstack'));
CREATE TABLE IF NOT EXISTS b35.reviews (
  run uuid NOT NULL REFERENCES b35.jobs(run),
  turn smallint NOT NULL CHECK(turn BETWEEN 1 AND 8),
  hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
  files jsonb,
  approved boolean,
  diagnostic text,
  PRIMARY KEY(run,turn),
  CHECK((approved IS NULL) = (files IS NOT NULL))
);
GRANT SELECT,INSERT ON b35.targets TO atom_b3_app;
GRANT SELECT,INSERT,UPDATE(approved,files,diagnostic),DELETE ON b35.reviews TO atom_b3_app;
COMMIT;
