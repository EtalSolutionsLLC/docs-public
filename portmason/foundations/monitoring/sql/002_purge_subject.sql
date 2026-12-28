-- Install after 001_evidence_model.sql inside a trusted workspace schema.
-- Routine writes remain append-only. Explicit subject erasure is privileged,
-- serialized, and transactional. Shared evidence blocks erasure rather than
-- silently damaging another subject's findings.
CREATE FUNCTION monitoring_purge_subject(subject uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path FROM CURRENT
SET lock_timeout = '5s'
AS $purge$
DECLARE
  collection_ids uuid[];
  observation_ids uuid[];
  entity_ids uuid[];
  finding_ids uuid[];
  relation_name text;
BEGIN
  LOCK TABLE monitoring_entities, monitoring_collections,
    monitoring_observations, monitoring_findings,
    monitoring_relationships, monitoring_finding_evidence
    IN ACCESS EXCLUSIVE MODE;

  IF NOT EXISTS (SELECT 1 FROM monitoring_entities WHERE id=subject) THEN RETURN; END IF;
  SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO collection_ids
    FROM monitoring_collections WHERE subject_id=subject;
  IF EXISTS (SELECT 1 FROM monitoring_observations
      WHERE entity_id=subject AND NOT (collection_id=ANY(collection_ids))) THEN
    RAISE EXCEPTION 'Subject has observations owned by another collection' USING ERRCODE='23503';
  END IF;
  SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO observation_ids
    FROM monitoring_observations WHERE collection_id=ANY(collection_ids);
  SELECT coalesce(array_agg(DISTINCT o.entity_id),'{}'::uuid[]) || ARRAY[subject]
    INTO entity_ids FROM monitoring_observations o
    WHERE o.id=ANY(observation_ids) AND NOT EXISTS (
      SELECT 1 FROM monitoring_observations other
      WHERE other.entity_id=o.entity_id AND NOT (other.id=ANY(observation_ids))
    );
  SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO finding_ids
    FROM monitoring_findings WHERE subject_id=ANY(entity_ids);
  IF EXISTS (
    SELECT 1 FROM monitoring_finding_evidence
    WHERE NOT (finding_id=ANY(finding_ids)) AND (
      observation_id=ANY(observation_ids) OR collection_id=ANY(collection_ids)
      OR supporting_finding_id=ANY(finding_ids)
    )
  ) THEN
    RAISE EXCEPTION 'Evidence supports another subject; resolve its references before deletion'
      USING ERRCODE='23503';
  END IF;

  -- Access-exclusive locks prevent another transaction observing disabled
  -- triggers. Any exception rolls back both erasure and trigger changes.
  FOREACH relation_name IN ARRAY ARRAY[
    'monitoring_entities','monitoring_collections','monitoring_observations',
    'monitoring_findings','monitoring_relationships','monitoring_finding_evidence'
  ] LOOP
    EXECUTE format('ALTER TABLE %I.%I DISABLE TRIGGER monitoring_immutable',
      current_schema(),relation_name);
  END LOOP;

  DELETE FROM monitoring_finding_evidence WHERE finding_id=ANY(finding_ids);
  DELETE FROM monitoring_findings WHERE id=ANY(finding_ids);
  DELETE FROM monitoring_relationships WHERE observation_id=ANY(observation_ids)
    OR from_entity_id=subject OR to_entity_id=subject;
  DELETE FROM monitoring_observations WHERE id=ANY(observation_ids);
  DELETE FROM monitoring_collections WHERE id=ANY(collection_ids);
  DELETE FROM monitoring_entities e WHERE e.id=ANY(entity_ids)
    AND NOT EXISTS (SELECT 1 FROM monitoring_observations WHERE entity_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM monitoring_collections WHERE subject_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM monitoring_findings WHERE subject_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM monitoring_relationships
      WHERE from_entity_id=e.id OR to_entity_id=e.id);
  IF EXISTS (SELECT 1 FROM monitoring_entities WHERE id=subject) THEN
    RAISE EXCEPTION 'Subject still has shared evidence references' USING ERRCODE='23503';
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'monitoring_entities','monitoring_collections','monitoring_observations',
    'monitoring_findings','monitoring_relationships','monitoring_finding_evidence'
  ] LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE TRIGGER monitoring_immutable',
      current_schema(),relation_name);
  END LOOP;
END
$purge$;
REVOKE ALL ON FUNCTION monitoring_purge_subject(uuid) FROM PUBLIC;
