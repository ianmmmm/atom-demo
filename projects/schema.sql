BEGIN;
CREATE SCHEMA IF NOT EXISTS b1;

CREATE TABLE IF NOT EXISTS b1.owners (
  id text PRIMARY KEY,
  expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS b1.projects (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES b1.owners,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  latest uuid,
  seq integer NOT NULL DEFAULT 0,
  updated timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner,id),
  CHECK ((latest IS NULL) = (revision = 0))
);

-- A run doubles as the receipt. A clarification continues the task in a fresh run.
CREATE TABLE IF NOT EXISTS b1.runs (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  project uuid NOT NULL,
  task uuid NOT NULL,
  request text NOT NULL,
  fingerprint text NOT NULL,
  revision integer NOT NULL,
  base uuid,
  retry_of uuid,
  goal text NOT NULL,
  question text,
  reply text,
  used smallint NOT NULL CHECK(used BETWEEN 0 AND 8),
  state text NOT NULL CHECK(state IN ('running','waiting','answered','saved','cancelled','interrupted','failed','unsupported','stopped')),
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL DEFAULT clock_timestamp()+interval '180 seconds',
  UNIQUE(owner,request),
  UNIQUE(project,id),
  FOREIGN KEY(owner,project) REFERENCES b1.projects(owner,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS b1_active ON b1.runs(project) WHERE state IN ('running','waiting');
CREATE INDEX IF NOT EXISTS b1_owner_time ON b1.runs(owner,created);

CREATE TABLE IF NOT EXISTS b1.events (
  project uuid NOT NULL,
  seq integer NOT NULL,
  id uuid NOT NULL UNIQUE,
  run uuid NOT NULL,
  task uuid NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  payload jsonb NOT NULL,
  PRIMARY KEY(project,seq),
  FOREIGN KEY(project,run) REFERENCES b1.runs(project,id)
);
CREATE TABLE IF NOT EXISTS b1.blobs (
  project uuid NOT NULL REFERENCES b1.projects,
  hash text NOT NULL,
  source text NOT NULL CHECK(octet_length(source) BETWEEN 1 AND 65536),
  PRIMARY KEY(project,hash)
);
CREATE TABLE IF NOT EXISTS b1.snapshots (
  project uuid NOT NULL,
  id uuid NOT NULL,
  run uuid NOT NULL UNIQUE,
  revision integer NOT NULL,
  parent uuid,
  profile text NOT NULL,
  hash text NOT NULL,
  manifest jsonb NOT NULL,
  materials jsonb NOT NULL,
  evidence jsonb NOT NULL,
  changes jsonb NOT NULL,
  PRIMARY KEY(project,id),
  UNIQUE(project,revision),
  FOREIGN KEY(project,run) REFERENCES b1.runs(project,id),
  FOREIGN KEY(project,parent) REFERENCES b1.snapshots(project,id)
);
COMMIT;
