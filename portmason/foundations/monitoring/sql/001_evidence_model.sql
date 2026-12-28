
-- Portmason monitoring evidence model, version 1.
-- Installed inside each application's isolated workspace schema.
-- Definitions and evidence are append-only for runtime roles.

CREATE TABLE monitoring_definitions (
  kind text NOT NULL CHECK (kind IN (
    'entity','observation','event','relationship','insight','extractor','rule'
  )),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_.-]*$'),
  version integer NOT NULL CHECK (version > 0),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, code, version),
  CHECK (jsonb_typeof(document->'attributes') = 'object'
         AND document ? 'attributes')
);

CREATE TABLE monitoring_entities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  definition_kind text NOT NULL DEFAULT 'entity' CHECK (definition_kind='entity'),
  type_code text NOT NULL,
  type_version integer NOT NULL,
  identity_key text NOT NULL CHECK (length(identity_key) BETWEEN 1 AND 2048),
  attributes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (definition_kind,type_code,type_version)
    REFERENCES monitoring_definitions(kind,code,version),
  UNIQUE (type_code, identity_key)
);

CREATE TABLE monitoring_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES monitoring_entities(id),
  source_key text NOT NULL,
  source_uri text NOT NULL,
  extractor_kind text NOT NULL DEFAULT 'extractor' CHECK (extractor_kind='extractor'),
  extractor_code text NOT NULL,
  extractor_version integer NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success','partial','failed')),
  coverage jsonb NOT NULL CHECK (
    jsonb_typeof(coverage)='object'
    AND coverage ? 'complete'
    AND jsonb_typeof(coverage->'complete')='boolean'
  ),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (extractor_kind,extractor_code,extractor_version)
    REFERENCES monitoring_definitions(kind,code,version),
  CHECK (completed_at >= started_at),
  CHECK (outcome='success' OR coverage->>'complete'='false')
);

CREATE INDEX monitoring_collections_history
  ON monitoring_collections(subject_id,source_key,completed_at DESC);

CREATE TABLE monitoring_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES monitoring_entities(id),
  collection_id uuid NOT NULL REFERENCES monitoring_collections(id),
  definition_kind text NOT NULL DEFAULT 'observation' CHECK (definition_kind='observation'),
  type_code text NOT NULL,
  type_version integer NOT NULL,
  observed_at timestamptz NOT NULL,
  source_uri text NOT NULL,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  evidence jsonb NOT NULL CHECK (
    jsonb_typeof(evidence)='object' AND evidence <> '{}'::jsonb
  ),
  attributes jsonb NOT NULL CHECK (jsonb_typeof(attributes)='object'),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (definition_kind,type_code,type_version)
    REFERENCES monitoring_definitions(kind,code,version)
);

CREATE INDEX monitoring_observations_history
  ON monitoring_observations(entity_id,type_code,observed_at DESC);

-- Events and insights share one immutable finding contract.
CREATE TABLE monitoring_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  definition_kind text NOT NULL CHECK (definition_kind IN ('event','insight')),
  type_code text NOT NULL,
  type_version integer NOT NULL,
  subject_id uuid NOT NULL REFERENCES monitoring_entities(id),
  rule_kind text NOT NULL DEFAULT 'rule' CHECK (rule_kind='rule'),
  rule_code text NOT NULL,
  rule_version integer NOT NULL,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  headline text NOT NULL CHECK (length(headline)>0),
  explanation text NOT NULL CHECK (length(explanation)>0),
  confidence numeric NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  attributes jsonb NOT NULL CHECK (jsonb_typeof(attributes)='object'),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (definition_kind,type_code,type_version)
    REFERENCES monitoring_definitions(kind,code,version),
  FOREIGN KEY (rule_kind,rule_code,rule_version)
    REFERENCES monitoring_definitions(kind,code,version),
  CHECK (window_end >= window_start)
);

CREATE INDEX monitoring_findings_history
  ON monitoring_findings(subject_id,type_code,window_end DESC);

CREATE TABLE monitoring_relationships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  definition_kind text NOT NULL DEFAULT 'relationship' CHECK (definition_kind='relationship'),
  type_code text NOT NULL,
  type_version integer NOT NULL,
  from_entity_id uuid NOT NULL REFERENCES monitoring_entities(id),
  to_entity_id uuid NOT NULL REFERENCES monitoring_entities(id),
  observation_id uuid NOT NULL REFERENCES monitoring_observations(id),
  observed_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes)='object'),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (definition_kind,type_code,type_version)
    REFERENCES monitoring_definitions(kind,code,version),
  CHECK (from_entity_id <> to_entity_id)
);

CREATE INDEX monitoring_relationships_from
  ON monitoring_relationships(from_entity_id,type_code,observed_at DESC);
CREATE INDEX monitoring_relationships_to
  ON monitoring_relationships(to_entity_id,type_code,observed_at DESC);

CREATE TABLE monitoring_finding_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id uuid NOT NULL REFERENCES monitoring_findings(id),
  observation_id uuid REFERENCES monitoring_observations(id),
  collection_id uuid REFERENCES monitoring_collections(id),
  supporting_finding_id uuid REFERENCES monitoring_findings(id),
  role text NOT NULL CHECK (role IN ('supports','contradicts','coverage')),
  explanation text NOT NULL CHECK (length(explanation)>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(observation_id,collection_id,supporting_finding_id)=1),
  CHECK (supporting_finding_id IS DISTINCT FROM finding_id)
);

CREATE INDEX monitoring_finding_evidence_finding
  ON monitoring_finding_evidence(finding_id);

CREATE VIEW monitoring_events AS
  SELECT * FROM monitoring_findings WHERE definition_kind='event';
CREATE VIEW monitoring_insights AS
  SELECT * FROM monitoring_findings WHERE definition_kind='insight';

CREATE FUNCTION monitoring_validate_attributes()
RETURNS trigger LANGUAGE plpgsql AS $validate$
DECLARE
  contract jsonb;
  field record;
  value jsonb;
  expected text;
BEGIN
  EXECUTE format(
    'SELECT document->''attributes'' FROM %I.monitoring_definitions
     WHERE kind=$1 AND code=$2 AND version=$3', TG_TABLE_SCHEMA
  ) INTO contract USING NEW.definition_kind,NEW.type_code,NEW.type_version;

  IF contract IS NULL THEN
    RAISE EXCEPTION 'Missing versioned monitoring definition';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(NEW.attributes) AS keys(key)
    WHERE NOT contract ? keys.key
  ) THEN
    RAISE EXCEPTION 'Attribute is not declared by the monitoring definition';
  END IF;

  FOR field IN SELECT * FROM jsonb_each(contract) LOOP
    value := NEW.attributes->field.key;
    expected := field.value->>'type';
    IF value IS NULL THEN
      IF field.value->>'required'='true' THEN
        RAISE EXCEPTION 'Required monitoring attribute missing: %',field.key;
      END IF;
    ELSIF jsonb_typeof(value) <> expected THEN
      RAISE EXCEPTION 'Invalid monitoring attribute type: %',field.key;
    END IF;
  END LOOP;
  RETURN NEW;
END
$validate$;

CREATE FUNCTION monitoring_validate_definition()
RETURNS trigger LANGUAGE plpgsql AS $definition$
DECLARE field record;
BEGIN
  FOR field IN SELECT * FROM jsonb_each(NEW.document->'attributes') LOOP
    IF jsonb_typeof(field.value) <> 'object'
       OR NOT field.value ? 'type'
       OR field.value->>'type' NOT IN ('string','number','boolean','object','array')
       OR (field.value ? 'required'
           AND jsonb_typeof(field.value->'required') <> 'boolean')
       OR EXISTS (
         SELECT 1 FROM jsonb_object_keys(field.value) AS keys(key)
         WHERE keys.key NOT IN ('type','required')
       ) THEN
      RAISE EXCEPTION 'Unsupported monitoring attribute contract: %',field.key;
    END IF;
  END LOOP;
  RETURN NEW;
END
$definition$;

CREATE TRIGGER monitoring_definition_contract
  BEFORE INSERT ON monitoring_definitions
  FOR EACH ROW EXECUTE FUNCTION monitoring_validate_definition();

CREATE FUNCTION monitoring_immutable()
RETURNS trigger LANGUAGE plpgsql AS $immutable$
BEGIN
  RAISE EXCEPTION 'Monitoring evidence is immutable; append a new version or record';
END
$immutable$;

DO $triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'monitoring_definitions','monitoring_entities','monitoring_collections',
    'monitoring_observations','monitoring_findings','monitoring_relationships',
    'monitoring_finding_evidence'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER monitoring_immutable BEFORE UPDATE OR DELETE ON %I
       FOR EACH ROW EXECUTE FUNCTION monitoring_immutable()',table_name);
  END LOOP;

  FOREACH table_name IN ARRAY ARRAY[
    'monitoring_entities','monitoring_observations',
    'monitoring_findings','monitoring_relationships'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER monitoring_attributes BEFORE INSERT ON %I
       FOR EACH ROW EXECUTE FUNCTION monitoring_validate_attributes()',table_name);
  END LOOP;
END
$triggers$;

-- Deferred so a finding and its supporting evidence can be inserted atomically.
CREATE FUNCTION monitoring_require_evidence()
RETURNS trigger LANGUAGE plpgsql AS $evidence$
DECLARE present boolean;
BEGIN
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM %I.monitoring_finding_evidence
     WHERE finding_id=$1 AND role=''supports'')',TG_TABLE_SCHEMA
  ) INTO present USING NEW.id;
  IF NOT present THEN
    RAISE EXCEPTION 'A monitoring finding requires supporting evidence';
  END IF;
  RETURN NEW;
END
$evidence$;

CREATE CONSTRAINT TRIGGER monitoring_finding_requires_evidence
  AFTER INSERT ON monitoring_findings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION monitoring_require_evidence();

-- Definitions describe contracts, not executable SQL or JavaScript.
INSERT INTO monitoring_definitions(kind,code,version,document) VALUES
('entity','company',1,
 '{"attributes":{"name":{"type":"string","required":true},"domain":{"type":"string"}}}'),
('entity','job_opening',1,
 '{"attributes":{"title":{"type":"string","required":true}}}'),
('observation','job_opening',1,
 '{"attributes":{
   "title":{"type":"string","required":true},
   "sourceJobId":{"type":"string"},
   "department":{"type":"string"},
   "seniority":{"type":"string"},
   "location":{"type":"string"},
   "country":{"type":"string"},
   "employmentType":{"type":"string"},
   "canonicalUrl":{"type":"string","required":true},
   "postedAt":{"type":"string"}
 }}'),
('relationship','opening_at_company',1,'{"attributes":{}}'),
('event','job_opened',1,'{"attributes":{}}'),
('event','job_closed',1,'{"attributes":{}}'),
('insight','hiring_expansion',1,
 '{"attributes":{
   "newOpenings":{"type":"number","required":true},
   "baselineOpenings":{"type":"number","required":true},
   "department":{"type":"string"},
   "country":{"type":"string"}
 }}'),
('rule','hiring_expansion',1,
 '{"attributes":{},"status":"draft","executionEnabled":false,
   "requirements":[
     "Stable job identities and duplicate/repost handling",
     "Comparable collection coverage in both windows",
     "Complete successful collections before inferring closure",
     "Explicit minimum baseline history and versioned thresholds"
   ]}');
