import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ApiError, discovery, isCanonicalApiPath, request } from '../dist/index.js'

const fixture = JSON.parse(readFileSync(new URL('../../../contracts/shell/sdk-fixtures.json', import.meta.url)))

test('event envelopes retain optional fields and payload values', async () => {
  const {encodeEventEnvelope} = await import('../dist/index.js')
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
  const named = []
  globalThis.fetch = async (path, options) => { named.push(options.headers.get('X-FP-Open-Applications')); return Response.json({applications: []}) }
  await discovery.applications(fixture.resource.organizationId)
  await discovery.applications(fixture.resource.organizationId, undefined, ['org.example.mail', 'org.example.files'])
  assert.deepEqual(named, [null, 'org.example.mail,org.example.files'])
})

test('rejects path escapes and preserves typed API errors', async () => {
  for (const path of fixture.validApiPaths) assert.equal(isCanonicalApiPath(path), true)
  for (const path of fixture.invalidApiPaths) await assert.rejects(request(path), TypeError)
  globalThis.fetch = async () => Response.json({code:'ACCESS_DENIED', requestId:'request-1'}, {status:403})
  await assert.rejects(request('/api/v1/session'), error =>
    error instanceof ApiError && error.status === 403 && error.code === 'ACCESS_DENIED' &&
    error.requestId === 'request-1')
})

test('capability paths match the shared contract', async () => {
  const {capabilityPath} = await import('../dist/index.js')
  for (const {capability, major, suffix, path} of fixture.capabilityPathCases) {
    if (path === null) assert.throws(() => capabilityPath(capability, major, suffix), TypeError)
    else assert.equal(capabilityPath(capability, major, suffix), path)
  }
})

test('a provider change binds the tenant, reviewed revision and retry key', async () => {
  const {administration} = await import('../dist/index.js')
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/v1/admin/capability-providers')
    assert.equal(options.method, 'PUT')
    assert.equal(options.headers.get('X-FP-Organization'), 'org-household')
    assert.equal(options.headers.get('If-Match'), '"4"')
    assert.equal(options.headers.get('Idempotency-Key'), 'fixture-retry')
    assert.deepEqual(JSON.parse(options.body), {operation: 'reset', capability: 'org.example.files.store'})
    return Response.json({revision: 5})
  }
  assert.deepEqual(await administration.changeCapabilityProvider('org-household',
    {operation: 'reset', capability: 'org.example.files.store'}, 4, 'fixture-retry'), {revision: 5})
})

test('capability availability matches the shared contract', async () => {
  const {capabilityAvailability} = await import('../dist/index.js')
  for (const {reports,expected} of fixture.availabilityCases) {
    const effective = reports.map(availability => ({capability: 'search', availability}))
    effective.push({capability: 'other', availability: 'unavailable'})
    assert.equal(capabilityAvailability('search', effective), expected ?? undefined)
  }
})

test('optional capability decisions match the shared contract', async () => {
  const {allowsOptionalContribution} = await import('../dist/index.js')
  for (const {required,effective,allowed} of fixture.optionalCapabilityCases) {
    assert.equal(allowsOptionalContribution(required, effective), allowed)
  }
})

test('membership addition binds the tenant, target, revision and retry key', async () => {
  const {administration} = await import('../dist/index.js')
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
  const path = '/api/v1/plugins/org.fuzzypeanut.files/upload/complete'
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
  const {ApiError, exportAudit, readAudit} = await import('../dist/index.js')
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

const respond = (status, body) => new Response(body === '' ? null : body, {status, headers: {'Content-Type': 'application/json'}})

test('error envelopes match the shared parity cases', async () => {
  const {ApiError, request} = await import('../dist/index.js')
  const previous = globalThis.fetch
  try {
    const replay = fixture.idempotencyCases.replayConflict
    for (const item of [...fixture.errorCases, {...replay, name: 'replay', method: 'POST'}]) {
      globalThis.fetch = async () => respond(item.status, item.body)
      await assert.rejects(request('/api/v1/fixture/error', {method: item.method}), error =>
        error instanceof ApiError && error.status === item.expected.status &&
        (error.code ?? null) === item.expected.code && (error.requestId ?? null) === item.expected.requestId, item.name)
    }
  } finally {
    globalThis.fetch = previous
  }
})

test('an error tells how long the server wants the client to wait', async () => {
  const {ApiError, request} = await import('../dist/index.js')
  const previous = globalThis.fetch
  try {
    for (const [header, seconds] of [['1', 1], ['120', 120], [undefined, undefined], ['-1', undefined], ['1.5', undefined],
      ['Wed, 21 Oct 2026 07:28:00 GMT', undefined], ['999999', undefined]]) {
      globalThis.fetch = async () => new Response(null, {status: 503, headers: header ? {'Retry-After': header} : {}})
      await assert.rejects(request('/api/v1/fixture/error'), error =>
        error instanceof ApiError && error.status === 503 && error.retryAfter === seconds, header)
    }
  } finally {
    globalThis.fetch = previous
  }
})

test('cursor iteration and limits match the shared parity cases', async () => {
  const {pages, pageLimit} = await import('../dist/index.js')
  for (const item of fixture.cursorCases) {
    const seen = []
    const fetch = async cursor => { seen.push(cursor ?? null); return item.pages[cursor ?? ''] }
    const collect = async () => { const ids = []; for await (const resource of pages(fetch)) ids.push(resource.reference.id); return ids }
    if (item.error) { await assert.rejects(collect(), TypeError, item.name); continue }
    assert.deepEqual(await collect(), item.ids, item.name)
    assert.deepEqual(seen, item.cursors, item.name)
  }
  for (const limit of [...fixture.invalidLimits, '50', 1.5, true]) assert.throws(() => pageLimit(limit), TypeError)
  for (const limit of fixture.validLimits) assert.equal(pageLimit(limit), limit)
  assert.equal(pageLimit(undefined), undefined)
})

test('generated operations require and forward idempotency keys', async () => {
  const {shell, appearance, ApiError} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const {key, missingKeys, replayConflict} = fixture.idempotencyCases
  try {
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({}) }
    for (const missing of missingKeys) {
      assert.throws(() => shell.createManagedAccount({idempotencyKey: missing, body: {displayName: 'A'}}), TypeError)
      assert.throws(() => appearance.updateAdministrativeOrganizationAppearance({organization: 'org-household',
        ifMatch: '"1"', idempotencyKey: missing, body: {branding: null, allowOverrides: true}}), TypeError)
    }
    assert.equal(calls, 0)
    globalThis.fetch = async (path, options) => {
      assert.equal(path, '/api/v1/admin/accounts')
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.get('Idempotency-Key'), key)
      assert.deepEqual(JSON.parse(options.body), {displayName: 'A'})
      return Response.json({accountId: '00000000-0000-4000-8000-000000000002'})
    }
    assert.deepEqual(await shell.createManagedAccount({idempotencyKey: key, body: {displayName: 'A'}}),
      {accountId: '00000000-0000-4000-8000-000000000002'})
    globalThis.fetch = async (path, options) => {
      assert.equal(path, '/api/v1/admin/server-appearance')
      assert.equal(options.method, 'PUT')
      assert.equal(options.headers.get('X-FP-Organization'), 'admin-org')
      assert.equal(options.headers.get('Idempotency-Key'), key)
      assert.equal(options.headers.get('If-Match'), '"3"')
      assert.equal(options.body, 'null')
      return Response.json({revision: 4, appearance: null})
    }
    assert.deepEqual(await appearance.updateServerAppearance({organization: 'admin-org',
      ifMatch: '"3"', idempotencyKey: key, body: null}), {revision: 4, appearance: null})
    globalThis.fetch = async () => respond(replayConflict.status, replayConflict.body)
    await assert.rejects(shell.createManagedAccount({idempotencyKey: key, body: {displayName: 'A'}}), error =>
      error instanceof ApiError && error.status === 409 && error.code === 'IDEMPOTENCY_CONFLICT' && error.requestId === 'request-replay')
  } finally {
    globalThis.fetch = previous
  }
})

test('signed application declarations are fetched for one plugin in the selected organization', async () => {
  const {shell} = await import('../dist/index.js')
  const previous = globalThis.fetch
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/v1/registry/settings/org.example.notes')
    assert.equal(options.headers.get('X-FP-Organization'), 'org-work')
    assert.equal(options.method, 'GET')
    assert.equal(options.cache, 'no-store')
    return Response.json({path:'/api/v1/plugins/org.example.notes/settings',settings:[]})
  }
  try {
    await shell.readApplicationSettings({organization:'org-work',plugin:'org.example.notes'})
    await assert.rejects(shell.readApplicationSettings({organization:'org-work',plugin:'..'}),TypeError)
  } finally { globalThis.fetch = previous }
})

test('managed application settings use only the administrative path and the selected organization', async () => {
  const {shell} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const calls = []
  const params = {level:'organization',organization:'org-work',plugin:'org.example.notes'}
  const body = {revision:0,requestId:'0d2712d5-2ade-4d97-ad81-b01e892e810a',values:{'org.example.notes.flag':false}}
  globalThis.fetch = async (path, options) => {
    assert.equal(options.headers.get('X-FP-Organization'), params.organization)
    assert.equal(options.cache, 'no-store')
    calls.push([path, options.method, options.body && JSON.parse(options.body)])
    return Response.json({})
  }
  try {
    await shell.listManagedApplications(params)
    await shell.readManagedSettings(params)
    await shell.writeManagedSettings({...params,body})
    const base = '/api/v1/admin/application-settings/organization'
    assert.deepEqual(calls,[[base,'GET',undefined],[base+'/'+params.plugin,'GET',undefined],[base+'/'+params.plugin,'PUT',body]])
    await assert.rejects(shell.writeManagedSettings({...params,plugin:'../other',body}),TypeError)
    await assert.rejects(shell.readManagedSettings({...params,level:'..'}),TypeError)
    const member = '1cb8dfc7-bfba-45f3-8ec4-e705cfc156a0'
    const diagnostic = '/api/v1/admin/application-diagnosis/' + member
    await shell.listDiagnosticApplications({organization:params.organization,member})
    await shell.listDiagnosticApplications({...params,member})
    await shell.readApplicationDiagnosis({...params,member})
    assert.deepEqual(calls.slice(3),[[diagnostic,'GET',undefined],
      [diagnostic+'?plugin='+params.plugin,'GET',undefined],[diagnostic+'/'+params.plugin,'GET',undefined]])
    const check = {inputs:{sender:'a@example.test'}}
    await shell.runApplicationTest({...params,member,setting:params.plugin+'.blocked',body:check})
    assert.deepEqual(calls.at(-1),[diagnostic+'/'+params.plugin+'/'+params.plugin+'.blocked','POST',check])
    await assert.rejects(shell.runApplicationTest({...params,member,setting:'../other',body:check}),TypeError)
    await assert.rejects(shell.readApplicationDiagnosis({...params,member:'../other'}),TypeError)
    await assert.rejects(shell.readApplicationDiagnosis({...params,member,plugin:'../other'}),TypeError)
  } finally { globalThis.fetch = previous }
})

test('managed settings mutations expose unknown outcomes without an automatic retry', async () => {
  const {shell} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const params = {level:'organization',organization:'org-work',plugin:'org.example.notes',
    body:{revision:1,requestId:'0d2712d5-2ade-4d97-ad81-b01e892e810b',values:{'org.example.notes.flag':false}}}
  const calls = []
  try {
    for (const [status, code] of [[503,'OPERATION_NOT_DISPATCHED'],[403,'OPERATION_DENIED'],
      [503,'OPERATION_OUTCOME_UNKNOWN'],[403,'OPERATION_OUTCOME_UNKNOWN']]) {
      globalThis.fetch = async (path, options) => {
        calls.push(JSON.parse(options.body))
        return Response.json({code},{status})
      }
      await assert.rejects(shell.writeManagedSettings(params), error =>
        error instanceof ApiError && error.status === status && error.code === code)
    }
    globalThis.fetch = async (path, options) => {
      calls.push(JSON.parse(options.body))
      return Response.json({snapshot:{revision:2,values:params.body.values},settings:[]})
    }
    assert.equal((await shell.writeManagedSettings(params)).snapshot.revision,2)
    assert.deepEqual(calls, Array(5).fill(params.body))
  } finally { globalThis.fetch = previous }
})

test('generated clients cover every in-scope operation', async () => {
  const sdk = await import('../dist/index.js')
  const counts = {
    shell: 91,
    appearance: 9,
    pluginSettings: 9
  }
  for (const [name, count] of Object.entries(counts)) {
    const module = sdk[name]
    assert.equal(module.OPERATIONS.length, count, name)
    for (const id of module.OPERATIONS) assert.equal(typeof (module[id] ?? module[`${id}Url`]), 'function', id)
  }
  assert.equal(sdk.shell.getApprovedModuleUrl({organization: 'org household', plugin: 'org.fuzzypeanut.files', digest: 'a'.repeat(64)}),
    `/api/v1/ui/org%20household/org.fuzzypeanut.files/${'a'.repeat(64)}`)
  assert.equal(sdk.pluginConfigurationContract, undefined)
  assert.equal(sdk.pluginConfiguration, undefined)
})

test('settings v1 uses the discovered path and the active organization for every operation', async () => {
  const {pluginSettings} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const seen = []
  const inherited = []
  globalThis.fetch = async (path, options) => {
    inherited.push(options.headers.get('X-FP-Include-Inherited'))
    assert.equal(options.headers.get('X-FP-Organization'),'org-work')
    seen.push([path,options.method,options.body ? JSON.parse(options.body) : null])
    return Response.json({})
  }
  try {
    const path='/api/v1/plugins/org.example.notes/editor/settings'
    const params={path,organization:'org-work'}
    const member='927464a1-9d44-4014-a964-ce97eb790ea4'
    const body={revision:2,requestId:member,values:{'org.example.notes.topic':null}}
    for (const level of ['Server','Organization','Personal']) {
      await pluginSettings['read'+level+'Settings'](params)
      await pluginSettings['write'+level+'Settings']({...params,body})
      assert.deepEqual(seen.splice(0),[[path+'/'+level.toLowerCase(),'GET',null],[path+'/'+level.toLowerCase(),'PUT',body]])
    }
    assert.deepEqual(inherited.splice(0),Array(6).fill(null))
    await pluginSettings.readOrganizationSettings({...params,includeInherited:'server'})
    assert.deepEqual(inherited,['server'])
    assert.deepEqual(seen.splice(0),[[path+'/organization','GET',null]])
    await pluginSettings.readEffectiveSettings(params)
    await pluginSettings.readDiagnosisSettings({...params,member})
    const check = {inputs:{topic:'work'}}
    await pluginSettings.runDiagnosticTest({...params,member,setting:'org.example.notes.topic',body:check})
    assert.deepEqual(seen,[[path+'/effective','GET',null],[path+'/diagnosis/'+member,'GET',null],
      [path+'/diagnosis/'+member+'/test/org.example.notes.topic','POST',check]])
    for (const invalid of [path+'?actor=other',path+'/',path+'/../settings','/api/v1/admin/settings',
      '/api/v1/plugins/org.example.notes/export','//other.invalid/settings']) {
      assert.throws(()=>pluginSettings.writePersonalSettings({...params,path:invalid,body}),TypeError)
    }
  } finally { globalThis.fetch=previous }
})

test('deletion confirmation carries only safe counts and cannot become an ordinary limit review', async () => {
  const previous = globalThis.fetch
  const impact = {confirmation:'opaque',members:3,items:0,graceDays:7}
  const code = 'DELETION_CONFIRMATION_REQUIRED'
  try {
    for (const patch of [{},{organizations:['elsewhere']},{members:-1},{items:0.5},{items:2**53},
      {graceDays:0},{organizations:['x','x']},{names:['private']},{confirmation:''}]) {
      globalThis.fetch = async ()=>Response.json({code,...impact,...patch},{status:409})
      await assert.rejects(request('/api/v1/test',{method:'PUT'}),error=>{
        assert.ok(error instanceof ApiError)
        assert.equal(error.limitConfirmation,undefined)
        const valid = !Object.keys(patch).length || patch.organizations?.length===1
        assert.deepEqual(error.deletionConfirmation,valid ? {...impact,...patch} : undefined)
        return true
      })
    }
  } finally { globalThis.fetch = previous }
})

test('server sign-in changes bind a revision and retain only well formed limit confirmations', async () => {
  const {administration, ApiError} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const path = '/api/v1/admin/server-authentication-policy'
  const proposed = {restricted:true,allowedProviders:['example']}
  const challenge = {confirmation:'a'.repeat(64),organizations:['elsewhere']}
  let response = {}
  globalThis.fetch = async (url,options)=>{
    assert.equal(url,path)
    assert.equal(options.headers.get('X-FP-Organization'),'home')
    if (options.method==='GET') return Response.json({revision:2})
    assert.equal(options.method,'PUT')
    assert.equal(options.headers.get('If-Match'),'"2"')
    assert.equal(options.headers.get('Idempotency-Key'),'replay')
    assert.deepEqual(JSON.parse(options.body),proposed)
    return Response.json(response,{status:409})
  }
  try {
    assert.deepEqual(await administration.serverAuthenticationPolicy('home'),{revision:2})
    for (const patch of [{},{organizations:[]},{organizations:['x','x']},{organizations:[null]},
                          {confirmation:''},{code:'SIGN_IN_LOCKOUT'}]) {
      response={code:'LIMIT_CONFIRMATION_REQUIRED',...challenge,...patch}
      await assert.rejects(administration.setServerAuthenticationPolicy('home',proposed,2,'replay'),error=>{
        assert.ok(error instanceof ApiError)
        assert.deepEqual(error.limitConfirmation,Object.keys(patch).length ? undefined : challenge)
        return true
      })
    }
  } finally { globalThis.fetch = previous }
})

test('personal appearance uses the organization on both methods and binds the write receipt', async () => {
  const {appearance} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const seen = []
  globalThis.fetch = async (path, options) => {
    seen.push([path, options.method, options.headers.get('X-FP-Organization'),
      options.headers.get('Idempotency-Key'), options.body ? JSON.parse(options.body) : null])
    return Response.json({revision:1,preferences:null})
  }
  try {
    const organization = 'org-work'
    const path = '/api/v1/session/personal-appearance'
    const key = '0717846e-1eeb-4ac7-b2bb-bc2c8efa4459'
    const body = {revision:0,preferences:{appearance:'dark',density:'standard',selected:'default',custom:null,
      font:'system',navigation:{collapsed:false,expanded:['org.example.parent']}}}
    await appearance.readPersonalAppearance({organization})
    await appearance.writePersonalAppearance({organization,idempotencyKey:key,body})
    assert.deepEqual(seen, [[path,'GET',organization,null,null],[path,'PUT',organization,key,body]])
    assert.throws(()=>appearance.writePersonalAppearance({organization,body}),TypeError)
  } finally { globalThis.fetch = previous }
})

test('managed settings retain only explicit, ordered numeric bounds on a limit conflict', async () => {
  const {shell, ApiError} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const params = {level:'organization', plugin:'org.example.notes', organization:'home',
    body:{requestId:crypto.randomUUID(), revision:0, values:{'org.example.notes.days':{max:9}}}}
  try {
    for (const [status,code,min,max,valid] of [[409,'LIMIT_CONFLICT',null,7,true],
        [409,'LIMIT_CONFLICT',0,null,true],[409,'LIMIT_CONFLICT',3,3,true],
        [409,'LIMIT_CONFLICT',-1,-2,false],[409,'LIMIT_CONFLICT',undefined,3,false],
        [409,'LIMIT_CONFLICT',null,'3',false],[400,'LIMIT_CONFLICT',0,null,false],
        [409,'STALE_REVISION',0,9,false]]) {
      globalThis.fetch = async ()=>Response.json({code,min,max,secret:'unrelated'},{status})
      await assert.rejects(shell.writeManagedSettings(params),error=>{
        assert.ok(error instanceof ApiError)
        assert.deepEqual(error.limitRange,valid ? {min,max} : undefined)
        assert.doesNotMatch(JSON.stringify(error),/unrelated/)
        return true
      })
    }
  } finally { globalThis.fetch = previous }
})

test('facades keep their established wire requests', async () => {
  const {administration, readAudit} = await import('../dist/index.js')
  const previous = globalThis.fetch
  const seen = []
  globalThis.fetch = async (path, options) => {
    seen.push([path, options.method, options.headers.get('X-FP-Organization'), options.headers.get('If-Match'),
      options.headers.get('Idempotency-Key'), options.body ?? null])
    return Response.json({})
  }
  try {
    await administration.changeConfiguredProvider('org-household', 'corporate-idp', 'activate', 4, 'k1')
    await administration.groupPermissions('org-household', 'family group')
    await administration.installPlugin('org-household', {candidate: 'c', architecture: 'arm64', grants: [], frontend: true}, 2, 'k2', undefined, 'rollback')
    await administration.admitPluginPackage('org-household', '{"signed":true}')
    await readAudit('org-household', 7)
    await administration.inviteAccount('a1', 't1', 'k3', undefined, 'org-household')
    await administration.resetAccountAuthenticator({login: 'admin', password: 'p', code: '123456', accountId: 'a2', token: 't2'}, 'k4')
    const fingerprint = 'a'.repeat(64)
    await administration.addSource('org-household', {name: 'mirror', url: 'file:///sources/mirror/', fingerprint, privateNetwork: false}, 0, 'k5')
    await administration.setSourceEnabled('org-household', 'mirror', fingerprint, false, 1, 'k6')
    await administration.removeSource('org-household', 'mirror', fingerprint, 2, 'k7')
    await administration.trustPublisher('org-household', {keyId: 'net.example.key', publisher: 'net.example', namespace: 'net.example', publicKey: 'p', fingerprint}, 3, 'k8')
    await administration.revokePublisher('org-household', 'net.example.key', fingerprint, 4, 'k9')
  } finally {
    globalThis.fetch = previous
  }
  assert.deepEqual(seen, [
    ['/api/v1/admin/authentication-providers/corporate-idp/activate', 'PUT', 'org-household', '"4"', 'k1', null],
    ['/api/v1/admin/group-permissions?groupId=family+group', 'GET', 'org-household', null, null, null],
    ['/api/v1/admin/plugins/rollback', 'PUT', 'org-household', '"2"', 'k2', '{"candidate":"c","architecture":"arm64","grants":[],"frontend":true}'],
    ['/api/v1/admin/plugins/admission', 'POST', 'org-household', null, null, '{"signed":true}'],
    ['/api/v1/admin/audit?after=7', 'GET', 'org-household', null, null, null],
    ['/api/v1/admin/accounts/invitations', 'POST', null, null, 'k3', '{"accountId":"a1","token":"t1","organizationId":"org-household"}'],
    ['/api/v1/admin/accounts/authenticator-reset', 'POST', null, null, 'k4',
      '{"login":"admin","password":"p","code":"123456","accountId":"a2","token":"t2"}'],
    ['/api/v1/admin/sources', 'PUT', 'org-household', '"0"', 'k5',
      `{"operation":"add","name":"mirror","url":"file:///sources/mirror/","fingerprint":"${'a'.repeat(64)}","privateNetwork":false}`],
    ['/api/v1/admin/sources', 'PUT', 'org-household', '"1"', 'k6', `{"operation":"disable","name":"mirror","fingerprint":"${'a'.repeat(64)}"}`],
    ['/api/v1/admin/sources', 'DELETE', 'org-household', '"2"', 'k7', `{"name":"mirror","fingerprint":"${'a'.repeat(64)}"}`],
    ['/api/v1/admin/publishers', 'PUT', 'org-household', '"3"', 'k8',
      `{"operation":"trust","keyId":"net.example.key","publisher":"net.example","namespace":"net.example","publicKey":"p","fingerprint":"${'a'.repeat(64)}"}`],
    ['/api/v1/admin/publishers', 'PUT', 'org-household', '"4"', 'k9', `{"operation":"revoke","keyId":"net.example.key","fingerprint":"${'a'.repeat(64)}"}`],
  ])
})

test('settings combining rules match the shared vectors', async () => {
  const {settings} = await import('../dist/index.js')
  const vectors = JSON.parse(readFileSync(new URL('../../../contracts/settings/combining-v1.json', import.meta.url)))
  for (const {levels, expected} of vectors.merge) {
    assert.deepEqual(settings.mergeLists(levels), expected)
  }
  for (const {levels, expected} of vectors.override) {
    assert.deepEqual(settings.resolveOverride(levels), expected)
  }
  for (const {levels, chosen, expected, error} of vectors.limit) {
    if (error) assert.throws(() => settings.resolveLimit(levels, chosen), RangeError)
    else assert.deepEqual(settings.resolveLimit(levels, chosen), expected)
  }
  assert.throws(() => settings.resolveLimit({}, NaN), RangeError)
  assert.throws(() => settings.resolveLimit({server: {min: Infinity}}, 0), RangeError)
  assert.throws(() => settings.resolveLimit({server: {min: true}}, 0), RangeError)
})

test('settings limit writes and impact match the shared vectors', async () => {
  const {settings} = await import('../dist/index.js')
  const vectors = JSON.parse(readFileSync(new URL('../../../contracts/settings/limit-writes-v1.json', import.meta.url)))
  for (const {inherited, proposal, expected, error} of vectors.conflict) {
    const check = () => settings.limitConflict(inherited, proposal)
    if (error) assert.throws(check, RangeError)
    else assert.deepEqual(check(), expected)
  }
  for (const {server, organizations, expected, error} of vectors.impact) {
    const check = () => settings.affectedOrganizations(server, new Map(Object.entries(organizations)))
    if (error) assert.throws(check, RangeError)
    else assert.deepEqual(check(), new Set(expected))
  }
  for (const proposal of [NaN, {max: Infinity}, true]) {
    assert.throws(() => settings.limitConflict({}, proposal), RangeError)
  }
})

test('Work with AI follows exact optional bindings and releases each contribution', async () => {
  const {registerWorkWithAI, aiCapabilities} = await import('../dist/index.js')
  const contract = readFileSync(new URL('../../../contracts/ai/v1.md', import.meta.url), 'utf8')
  assert.deepEqual(aiCapabilities, [...new Set(contract.match(/fp\.ai\.[a-z-]+/g))])
  const host = new AbortController()
  const required = {'fp.ai.translation':'1.0.0', 'fp.ai.ocr':'1.0.0'}
  const signals = []
  const show = (label, signal) => { assert.equal(label, 'Work with AI'); signals.push(signal) }
  let notify, removed = 0
  const context = {signal:host.signal, subscribeOptionalCapabilities(listener) {
    notify = listener
    listener({})
    return () => { removed++ }
  }}
  registerWorkWithAI({signal:host.signal}, required, show)()
  registerWorkWithAI(context, {}, show)()
  registerWorkWithAI(context, {'fp.ai.unknown':'1.0.0'}, show)()
  assert.equal(notify, undefined)
  const dispose = registerWorkWithAI(context, required, show)
  notify({'fp.ai.translation':'1.0.0'})
  notify({...required, 'fp.ai.ocr':'2.0.0'})
  assert.equal(signals.length, 0)
  notify(required)
  notify({...required, other:'1.0.0'})
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  notify({})
  assert.equal(signals[0].aborted, true)
  notify(required)
  dispose()
  dispose()
  notify(required)
  assert.equal(signals[1].aborted, true)
  assert.equal(removed, 1)
  registerWorkWithAI(context, required, show)
  notify(required)
  host.abort()
  assert.equal(signals.length, 3)
  assert.equal(signals[2].aborted, true)
  assert.equal(removed, 2)
})

test('settings override writes match the shared vectors', async () => {
  const {settings} = await import('../dist/index.js')
  const vectors = JSON.parse(readFileSync(new URL('../../../contracts/settings/override-writes-v1.json', import.meta.url)))
  for (const {declared, levels, target, proposal, expected} of vectors) {
    assert.equal(settings.canWriteOverride(declared, levels, target, proposal), expected)
  }
})
