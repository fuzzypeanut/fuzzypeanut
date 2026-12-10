-- PRD 0019 provider administration and browser binding migration at the database boundary. Runs inside one
-- transaction that is rolled back, after the conformance run has applied every migration.
\set ON_ERROR_STOP 1
BEGIN;
CREATE FUNCTION pg_temp.check(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF NOT ok THEN RAISE EXCEPTION 'FAILED %', label; END IF; RAISE NOTICE 'PASS %', label; END $$;
INSERT INTO canonical_user(id,display_name) VALUES
 ('00000000-0000-0000-0000-000000000001','admin'),('00000000-0000-0000-0000-000000000002','mover'),
 ('00000000-0000-0000-0000-000000000003','other');
INSERT INTO account_administrator VALUES ('00000000-0000-0000-0000-000000000001');
INSERT INTO provider(id,issuer,asserting_workload,enabled) VALUES ('local','urn:local','w-local',true);
INSERT INTO identity_binding(issuer,subject,provider_id,user_id) VALUES
 ('urn:local','s1','local','00000000-0000-0000-0000-000000000001'),
 ('urn:local','s2','local','00000000-0000-0000-0000-000000000002'),
 ('urn:local','s3','local','00000000-0000-0000-0000-000000000003');
INSERT INTO platform_session(digest,user_id,provider_id,issuer,subject,provider_revision,expires_at) VALUES
 (sha256('d1'),'00000000-0000-0000-0000-000000000001','local','urn:local','s1',0,now()+interval '1 hour'),
 (sha256('d2'),'00000000-0000-0000-0000-000000000002','local','urn:local','s2',0,now()+interval '1 hour'),
 (sha256('d3'),'00000000-0000-0000-0000-000000000003','local','urn:local','s3',0,now()+interval '1 hour');
\set P1 '''11111111-1111-8111-8111-111111111111'''
\set P2 '''22222222-2222-8222-8222-222222222222'''
\set R1 '''aaaaaaaa-0000-4000-8000-000000000001'''
\set dl 'clock_timestamp()+interval ''30 seconds'''
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P1,'primary','client','stage-oidc-provider',:R1,0,:dl)='saved','stage records profile and references');
SELECT pg_temp.check((SELECT (profile,endpoint_reference,credential_reference,enabled)=(:P1::uuid,'primary','client',false) FROM provider WHERE id='oidc'),'provider row stores staged profile');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P1,'primary','client','stage-oidc-provider',:R1,0,:dl)='saved','exact replay returns saved');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P1,'primary','other','stage-oidc-provider',:R1,0,:dl)='conflict','conflicting replay returns conflict');
SELECT pg_temp.check((SELECT count(*)=1 FROM identity_operator_journal j JOIN oidc_provider_admin_receipt r ON r.request_id=j.id
  WHERE j.actor='00000000-0000-0000-0000-000000000001' AND j.provider_id='oidc' AND r.profile=:P1 AND r.endpoint_reference='primary' AND r.credential_reference='client'),'journal and receipt attribute actor, provider, profile and references');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P1,'primary','client','activate-oidc-provider',gen_random_uuid(),0,:dl)='conflict','activation without test conflicts');
SELECT pg_temp.check(record_oidc_provider_test(sha256('d1'),'oidc','https://idp.example','w-oidc',:P1,'jt1',:dl),'test recorded');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P2,'primary','client2','activate-oidc-provider',gen_random_uuid(),0,:dl)='conflict','changed catalog entry cannot activate');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P2,'primary','client2','stage-oidc-provider',gen_random_uuid(),0,:dl)='saved','changed profile restaged');
SELECT pg_temp.check((SELECT revision=1 AND profile=:P2::uuid FROM provider WHERE id='oidc'),'restage bumps revision');
SELECT pg_temp.check(NOT EXISTS (SELECT FROM oidc_provider_test WHERE provider_id='oidc'),'restage invalidates tests');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P2,'primary','client2','stage-oidc-provider',gen_random_uuid(),1,:dl)='conflict','unchanged profile cannot restage');
SELECT pg_temp.check(record_oidc_provider_test(sha256('d1'),'oidc','https://idp.example','w-oidc',:P2,'jt2',:dl),'retest recorded');
SELECT pg_temp.check(administer_oidc_provider(sha256('d1'),'org','oidc','https://idp.example','w-oidc',:P2,'primary','client2','activate-oidc-provider',gen_random_uuid(),1,:dl)='saved','tested profile activates');
SELECT pg_temp.check((SELECT enabled FROM provider WHERE id='oidc'),'provider enabled');
SELECT pg_temp.check(administer_oidc_provider(sha256('d2'),'org','oidc','https://idp.example','w-oidc',:P2,'primary','client2','stage-oidc-provider',gen_random_uuid(),2,:dl)='denied','non-administrator denied');
-- Migration
INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id) VALUES (gen_random_uuid(),'fixture-history','fixture','00000000-0000-0000-0000-000000000002','local');
SELECT pg_temp.check(migrate_federated_identity(sha256('d2'),'oidc','https://idp.example','sub-B','w-oidc','jm1',:dl)='migrated','migration succeeds');
SELECT pg_temp.check((SELECT NOT enabled FROM identity_binding WHERE subject='s2'),'origin binding retired');
SELECT pg_temp.check((SELECT revoked_at IS NOT NULL FROM platform_session WHERE digest=sha256('d2')),'origin sessions revoked');
SELECT pg_temp.check((SELECT user_id='00000000-0000-0000-0000-000000000002' AND enabled FROM identity_binding WHERE issuer='https://idp.example' AND subject='sub-B'),'destination bound to same actor');
SELECT pg_temp.check((SELECT count(*)=3 FROM identity_operator_journal WHERE user_id='00000000-0000-0000-0000-000000000002'),'history preserved and migration journaled');
SELECT pg_temp.check(migrate_federated_identity(sha256('d3'),'oidc','https://idp.example','sub-B','w-oidc','jm2',:dl)='conflict','claimed destination conflicts');
SELECT pg_temp.check((SELECT enabled FROM identity_binding WHERE subject='s3') AND (SELECT revoked_at IS NULL FROM platform_session WHERE digest=sha256('d3')),'claimed destination changes nothing');
SELECT pg_temp.check(migrate_federated_identity(sha256('d2'),'oidc','https://idp.example','sub-Z','w-oidc','jm3',:dl)='denied','no live session denied');
SELECT pg_temp.check(migrate_federated_identity(sha256('d3'),'oidc','https://idp.example','sub-C','w-oidc','jm1',:dl)='denied','replayed proof denied');
SELECT pg_temp.check(migrate_federated_identity(sha256('d3'),'oidc','https://idp.example','sub-C','w-oidc','jm4',clock_timestamp()-interval '1 second')='denied','expired proof denied');
SELECT pg_temp.check(migrate_federated_identity(sha256('d3'),'oidc','https://other.example','sub-C','w-oidc','jm5',:dl)='denied','wrong issuer denied');
SELECT pg_temp.check(NOT EXISTS (SELECT FROM identity_binding WHERE subject='sub-C') AND (SELECT enabled FROM identity_binding WHERE subject='s3'),'denials change nothing');
SET ROLE fp_identity_runtime;
SELECT pg_temp.check(migrate_federated_identity(sha256('d1'),'oidc','https://idp.example','sub-A','w-oidc','jm6',:dl)='migrated','runtime role may execute migration');
RESET ROLE;
ROLLBACK;
