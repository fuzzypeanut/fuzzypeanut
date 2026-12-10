import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ApiError, discovery, isCanonicalApiPath, request } from '../src/index.ts'

const fixture = JSON.parse(readFileSync(new URL('../../../contracts/shell/sdk-fixtures.json', import.meta.url)))

test('event envelopes retain optional fields and payload values', async () => {
  const {encodeEventEnvelope} = await import('../src/index.ts')
  for (const event of fixture.eventEnvelopes) {
    assert.deepEqual(JSON.parse(encodeEventEnvelope(event)),event)
  }
})

test('organization-scoped discovery and credential-safe transport', async () => {
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/v1/registry/contributions')
    assert.equal(options.headers.get('X-FP-Organization'), fixture.resource.organizationId)
    assert.equal(options.headers.has('Authorization'), false)
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.redirect, 'error')
    return Response.json({applications: []})
  }
  assert.deepEqual(await discovery.applications(fixture.resource.organizationId), {applications:[]})
})

test('rejects path escapes and preserves typed API errors', async () => {
  for (const path of fixture.validApiPaths) assert.equal(isCanonicalApiPath(path), true)
  for (const path of fixture.invalidApiPaths) await assert.rejects(request(path), TypeError)
  globalThis.fetch = async () => Response.json({code:'ACCESS_DENIED', requestId:'request-1'}, {status:403})
  await assert.rejects(request('/api/v1/session'), error =>
    error instanceof ApiError && error.status === 403 && error.code === 'ACCESS_DENIED' &&
    error.requestId === 'request-1')
})

test('optional capability decisions match the shared contract', async () => {
  const {allowsOptionalContribution} = await import('../src/index.ts')
  for (const {required,effective,allowed} of fixture.optionalCapabilityCases) {
    assert.equal(allowsOptionalContribution(required, effective), allowed)
  }
})

test('membership addition binds the tenant, target, revision and retry key', async () => {
  const {administration} = await import('../src/index.ts')
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/v1/admin/organization-members/addition')
    assert.equal(options.method, 'POST')
    assert.equal(options.headers.get('X-FP-Organization'), 'org-household')
    assert.equal(options.headers.get('If-Match'), '"7"')
    assert.equal(options.headers.get('Idempotency-Key'), 'fixture-retry')
    assert.equal(options.headers.has('Authorization'), false)
    assert.deepEqual(JSON.parse(options.body), {memberId:'00000000-0000-4000-8000-000000000001'})
    return Response.json({revision:8,memberId:'00000000-0000-4000-8000-000000000001'})
  }
  const result = await administration.addOrganizationMember('org-household',
    '00000000-0000-4000-8000-000000000001',7,'fixture-retry')
  assert.equal(result.revision,8)
})

test('distinguishes undispatched and unconfirmed mutations', async () => {
  const previous = globalThis.fetch
  const path = '/api/v1/plugins/org.example.files/upload/complete'
  const options = {method: 'POST'}
  const codeIs = code => error => error instanceof ApiError && error.code === code
  try {
    globalThis.fetch = async () => Response.json({code:'OPERATION_NOT_DISPATCHED'}, {status:503})
    await assert.rejects(request(path, options), codeIs('OPERATION_NOT_DISPATCHED'))
    globalThis.fetch = async () => Response.json({code:'OPERATION_OUTCOME_UNKNOWN'}, {status:403})
    await assert.rejects(request(path, options), codeIs('OPERATION_OUTCOME_UNKNOWN'))
    globalThis.fetch = async () => { throw new TypeError('disconnected') }
    await assert.rejects(request(path, options), codeIs('OPERATION_OUTCOME_UNKNOWN'))
    await assert.rejects(request(path), TypeError)
    globalThis.fetch = async () => new Response('{"incomplete":', {status:202})
    await assert.rejects(request(path, options), codeIs('OPERATION_OUTCOME_UNKNOWN'))
    globalThis.fetch = async () => Response.json({id:'fixture'}, {status:202})
    assert.deepEqual(await request(path, options), {id:'fixture'})
  } finally {
    globalThis.fetch = previous
  }
})

test('audit filters and bounded export keep the tenant header and resume cursor', async () => {
  const {exportAudit, readAudit} = await import('../src/index.ts')
  const filter = {actorId:'00000000-0000-4000-8000-000000000001', action:'fixture.verified',
    since:'2026-01-01T00:00:00+01:00', until:''}
  globalThis.fetch = async (path, options) => {
    const url = new URL(path, 'https://admin.invalid')
    assert.equal(url.pathname, '/api/v1/admin/audit')
    assert.deepEqual(Object.fromEntries(url.searchParams), {after:'4', actorId:filter.actorId,
      action:'fixture.verified', since:'2026-01-01T00:00:00+01:00'})
    assert.equal(options.headers.get('X-FP-Organization'), 'org-household')
    return Response.json({items:[], nextSequence:null})
  }
  assert.deepEqual(await readAudit('org-household', 4, undefined, filter), {items:[], nextSequence:null})
  globalThis.fetch = async (path, options) => {
    assert.equal(new URL(path, 'https://admin.invalid').pathname, '/api/v1/admin/audit/export')
    assert.equal(options.headers['X-FP-Organization'], 'org-household')
    assert.equal(options.credentials, 'same-origin')
    return new Response('{"id":"a"}\n', {headers:{'Content-Type':'application/x-ndjson','FP-Audit-Next-Sequence':'10000'}})
  }
  const exported = await exportAudit('org-household', filter)
  assert.equal(exported.nextSequence, 10000)
  assert.equal(await exported.blob.text(), '{"id":"a"}\n')
  globalThis.fetch = async () => new Response('', {status:404})
  await assert.rejects(exportAudit('org-household'), error => error instanceof ApiError && error.status === 404)
  assert.throws(() => readAudit('org-household', -1), TypeError)
})
