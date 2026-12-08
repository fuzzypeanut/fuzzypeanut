import { request, type LocalCredentials, type Session } from '../../sdk-typescript/src/index'

const base = '/api/v1/auth/local/passkeys'
function post<T>(endpoint: string, body: object = {}) {
  return request<T>(base + endpoint, {method: 'POST', body: JSON.stringify(body)})
}

export function supportsPasskeys() {
  return typeof PublicKeyCredential !== 'undefined' &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function' &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function' &&
    typeof PublicKeyCredential.prototype.toJSON === 'function'
}

export async function signInWithPasskey(): Promise<Session> {
  const {challengeId, publicKey} = await post<{
    challengeId: string; publicKey: PublicKeyCredentialRequestOptionsJSON
  }>('/begin')
  const credential = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(publicKey)
  })
  if (!(credential instanceof PublicKeyCredential)) throw new Error('Passkey unavailable')
  return post('/finish', {challengeId, credential: credential.toJSON()})
}

export async function enrollPasskey(factors: LocalCredentials) {
  const {challengeId, publicKey} = await post<{
    challengeId: string; publicKey: PublicKeyCredentialCreationOptionsJSON
  }>('/enroll', factors)
  const credential = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(publicKey)
  })
  if (!(credential instanceof PublicKeyCredential)) throw new Error('Passkey unavailable')
  return post('/enroll/finish', {challengeId, credential: credential.toJSON()})
}
