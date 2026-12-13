-- Handoff 1.14 provider lookup against the migrated schema, with fixture rows inserted in one rolled-back
-- transaction (triggers and foreign keys off). Run with psql -v ON_ERROR_STOP=1 as the schema owner after creating
-- role fp_registry_runtime and applying components/registry/migrations in order.
\set ON_ERROR_STOP 1
BEGIN;
SET session_replication_role = replica;
INSERT INTO registry_authority VALUES (true, 1, '{}') ON CONFLICT DO NOTHING;
UPDATE registry_authority SET generation=1;
CREATE TEMP TABLE fx(org text, plugin text, cand text, req text, caps jsonb);
INSERT INTO fx VALUES
 ('org-a','net.household.addresses','sha256:'||repeat('1',64),'r1',
   '[{"id":"net.household.addresses.carddav","version":"1.0.0","route":"personal"},
     {"id":"net.household.addresses.lookup","version":"1.0.0","route":"personal"}]'),
 ('org-a','org.fuzzypeanut.calendar','sha256:'||repeat('2',64),'r2',
   '[{"id":"org.fuzzypeanut.calendar.caldav","version":"1.0.0","route":"personal"}]'),
 -- Names another plugin's capability. Manifest validation refuses this; the lookup must not match it either.
 ('org-a','org.other.app','sha256:'||repeat('3',64),'r3',
   '[{"id":"net.household.addresses.carddav","version":"1.0.0","route":"personal"}]');
INSERT INTO registry_candidate SELECT cand,'amd64',plugin,'1.0.0',
  jsonb_build_object('category','application','capabilities',jsonb_build_object('provided',caps)),'{}' FROM fx;
INSERT INTO registry_approval SELECT org,plugin,cand,'amd64',1,'["p"]',true,null FROM fx;
INSERT INTO registry_intent SELECT org,req,plugin,cand,'amd64',1,1,
  jsonb_build_object('grants','["p"]'::jsonb,'routingPlans',jsonb_build_array(jsonb_build_object(
    'routeId','personal','prefix','/api/v1/plugins/'||plugin,'methods',jsonb_build_array('GET','POST')))) FROM fx;
INSERT INTO registry_active SELECT org,plugin,cand,'amd64' FROM fx;
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key,allow_activation) VALUES ('act','org-a','k','pk',true);
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key,allow_route_lookup) VALUES ('gw','org-a','g','gpk',true);
INSERT INTO registry_runtime_activation (organization,plugin,request_id,target,activator,key_id)
  SELECT org,plugin,req,'compose','act','k' FROM fx;
INSERT INTO registry_execution_observation (organization,request_id,target,state) SELECT org,req,'compose','running' FROM fx;
SET session_replication_role = origin;
SET ROLE fp_registry_runtime;
-- The Registry's query (routing.rs, provider), with the gateway key's claims inlined.
CREATE TEMP VIEW lookup AS SELECT p.organization, p.plugin, p.version, p.path, p.capability
  FROM registry_capability_providers p
  JOIN registry_controller_key k ON k.organization=p.organization AND k.issuer='gw' AND k.key_id='g' AND k.public_key='gpk'
     AND k.allow_route_lookup AND NOT k.withdrawn;
DO $$
BEGIN
  ASSERT (SELECT array_agg(plugin||' '||path) FROM lookup WHERE organization='org-a' AND capability=plugin||'.carddav')
    = ARRAY['net.household.addresses /api/v1/plugins/net.household.addresses'], 'carddav provider';
  ASSERT (SELECT array_agg(plugin||' '||path) FROM lookup WHERE organization='org-a' AND capability=plugin||'.caldav')
    = ARRAY['org.fuzzypeanut.calendar /api/v1/plugins/org.fuzzypeanut.calendar'], 'caldav provider';
  ASSERT NOT EXISTS (SELECT FROM lookup WHERE organization='org-b'), 'another organization sees nothing';
  RAISE NOTICE 'PASS capability providers resolve by own-namespace capability for any plugin ID';
END $$;
ROLLBACK;
