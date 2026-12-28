import assert from 'node:assert/strict'
import {test} from 'node:test'
import {workspaceLaunchUrl, readDestination, validApplicationPath, workspaceAddress} from '../src/workspace-route.ts'

test('the administration link goes to one workspace root on a separate HTTPS origin', () => {
  const site = 'https://app.example:8443'
  const link = (origin,org='org:home',app='org.example.notes') => workspaceLaunchUrl(origin,'admin.example',org,app)
  assert.equal(link(site),site+'/apps/org%3Ahome/org.example.notes')
  assert.deepEqual(readDestination(new URL(link(site))),{organization:'org:home',plugin:'org.example.notes',path:'/'})
  for (const origin of [undefined,'invalid','http://app.example','https://admin.example:8443',
    'https://user@app.example',site+'/settings',site+'?member=1',site+'#token']) {
    assert.equal(link(origin),undefined)
  }
  for (const id of ['.','..','x/y','x?y','x#y','%2e']) {
    assert.equal(link(site,id),undefined)
    assert.equal(link(site,'home',id),undefined)
  }
})

test('workspace addresses preserve the application namespace and query', () => {
  const destination = {organization:'org:household', plugin:'org.fuzzypeanut.calendar', path:'/agenda?day=today'}
  const url = new URL(workspaceAddress(destination), 'https://workspace.example')
  assert.equal(url.pathname, '/apps/org%3Ahousehold/org.fuzzypeanut.calendar/agenda')
  assert.deepEqual(readDestination(url), destination)
  const rootQuery = {...destination,path:'/?filter=today'}
  assert.deepEqual(readDestination(new URL(workspaceAddress(rootQuery), url.origin)), rootQuery)
  assert.deepEqual(readDestination({pathname:'/apps/org-home/org.fuzzypeanut.calendar', search:''}), {
    organization:'org-home', plugin:'org.fuzzypeanut.calendar', path:'/'
  })
})

test('application routes reject escaped separators, traversal and other origins', () => {
  for (const path of ['//example.org','https://example.org','/one/../two','/%2e%2e/two',
    '/one%2ftwo','/one#two','/one\\two','/one?x=a\nb']) {
    assert.equal(validApplicationPath(path), false, path)
  }
  assert.equal(validApplicationPath('/?filter=two%20words'),true)
  assert.equal(readDestination({pathname:'/apps/org%2Felse/org.fuzzypeanut.calendar', search:''}),undefined)
  assert.equal(readDestination({pathname:'/api/v1/plugins/org.fuzzypeanut.calendar', search:''}),undefined)
})
