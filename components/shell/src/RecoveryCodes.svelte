<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError, localSession} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import AuthenticatorSetup from './AuthenticatorSetup.svelte'

  let open = $state(false)
  let login = $state('')
  let password = $state('')
  let code = $state('')
  let newPassword = $state('')
  type Operation = 'recovery'|'authenticator'|'password'|'passkeys'|'one-passkey'
  let kind = $state<Operation>('recovery')
  let message = $state('')
  const titles: Record<Operation,string> = {
    recovery:'Replace recovery codes',authenticator:'Replace authenticator',password:'Change password',passkeys:'Remove all passkeys','one-passkey':'Remove a passkey'
  }
  let keys = $state<{id:string; enrolledAt:string|null}[]>()
  let keyId = $state('')
  let codes = $state<string[]>([])
  let ceremony = $state<{ceremonyId:string; seed:string}>()
  let newCode = $state('')
  let busy = $state(false)
  let error = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  function begin(operation: Operation) {
    kind = operation
    login = ''
    password = ''
    code = ''
    newPassword = ''
    message = ''
    codes = []
    keys = undefined
    keyId = ''
    error = ''
    ceremony = undefined
    newCode = ''
    open = true
  }

  // Closing an unfinished replacement cancels it. The current authenticator stays active either way.
  function abandon() {
    const pending = ceremony
    ceremony = undefined
    newCode = ''
    if (pending) void localSession.cancelAuthenticatorReplacement(pending.ceremonyId).catch(() => {})
  }

  $effect(() => {
    if (!open) {
      abandon()
      codes = []
      password = ''
      newPassword = ''
      code = ''
    }
  })

  function replacementError(failure: unknown) {
    const code = failure instanceof ApiError ? failure.code : undefined
    if (code === 'AUTHENTICATOR_VERIFICATION_FAILED') return 'Enter the current six-digit code from the new authenticator.'
    if (code === 'RATE_LIMITED') return 'Too many attempts. Wait a minute, then enter a fresh code.'
    if (code === 'REPLACEMENT_UNAVAILABLE' || code === 'AUTHENTICATION_REQUIRED') {
      ceremony = undefined
      return 'This replacement is no longer available. Start again if your authenticator was not replaced.'
    }
    return 'The replacement could not be confirmed. Enter a fresh code to retry. If it completed, sign in with the new authenticator and replace your recovery codes.'
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    busy = true
    error = ''
    try {
      if (kind === 'one-passkey') {
        if (!keys) {
          keys = (await localSession.listPasskeys(login,scope.signal)).keys
        } else {
          await localSession.removePasskey({login,password,code,keyId},scope.signal)
          if (open) message = 'Passkey removed.'
        }
      } else if (kind === 'authenticator') {
        if (!ceremony) {
          const started = await localSession.replaceAuthenticator({login,password,code},scope.signal)
          if (open) ceremony = {ceremonyId:started.ceremonyId,seed:started.seed}
          else void localSession.cancelAuthenticatorReplacement(started.ceremonyId).catch(() => {})
        } else {
          const result = await localSession.confirmAuthenticatorReplacement(
            {ceremonyId:ceremony.ceremonyId,code:newCode},scope.signal)
          ceremony = undefined
          if (open) {
            message = 'Authenticator replaced. Your other sessions were signed out.'
            codes = result.codes
          }
        }
      } else if (kind === 'recovery') {
        const result = await localSession.rotateRecoveryCodes({login,password,code}, scope.signal)
        if (open) codes = result.codes
      } else if (kind === 'password') {
        await localSession.changePassword({login,password,code,newPassword},scope.signal)
        if (open) message = 'Password changed. Use the new password the next time you sign in.'
      } else {
        await localSession.removePasskeys({login,password,code},scope.signal)
        if (open) message = 'Passkeys removed. Use your local password and authenticator to sign in.'
      }
    } catch (failure) {
      if (scope.signal.aborted) return
      if (kind === 'authenticator' && ceremony) {
        error = replacementError(failure)
        return
      }
      error = failure instanceof ApiError && failure.status === 401
        ? 'Verify the local credentials for your signed-in account with a fresh code.'
        : kind === 'password' && failure instanceof ApiError && failure.status === 400
          ? 'Choose a different password with at least 15 characters.'
          : 'The change could not be confirmed. Verify with a fresh code to try again.'
    } finally {
      password = ''
      newPassword = ''
      code = ''
      newCode = ''
      busy = false
    }
  }
</script>

<section class="fp-panel" aria-label="Local credentials">
  <h2>Local credentials</h2>
  <Button onclick={() => begin('recovery')} disabled={busy}>Replace recovery codes</Button>
  <Button onclick={() => begin('authenticator')} disabled={busy}>Replace authenticator</Button>
  <Button onclick={() => begin('password')} disabled={busy}>Change password</Button>
  <Button onclick={() => begin('one-passkey')} disabled={busy}>Remove a passkey</Button>
  <Button onclick={() => begin('passkeys')} disabled={busy}>Remove all passkeys</Button>
</section>

<Dialog bind:open title={titles[kind]}>
  {#if codes.length}
    {#if message}<Status kind="success">{message}</Status>{/if}
    <p>Save these codes now. Each works once, and you can only view them in this dialog.</p>
    <ul aria-label="New recovery codes">
      {#each codes as replacement (replacement)}<li><code>{replacement}</code></li>{/each}
    </ul>
  {:else if kind === 'authenticator' && ceremony}
    <AuthenticatorSetup seed={ceremony.seed} />
    <p>Your current authenticator keeps working until you confirm a code from the new one.</p>
    <form class="fp-form" onsubmit={save}>
      <label>New authenticator code<input bind:value={newCode} autocomplete="one-time-code" inputmode="numeric"
        maxlength="6" pattern={'[0-9]{6}'} required></label>
      <Button type="submit" primary disabled={busy}>Verify and replace authenticator</Button>
      <Button onclick={() => { abandon(); open = false }} disabled={busy}>Cancel replacement</Button>
    </form>
    {#if error}<Status kind="error">{error}</Status>{/if}
  {:else if message}
    <Status kind="success">{message}</Status>
  {:else}
    {#if kind === 'recovery'}<p>Replacing your recovery codes invalidates all previous codes.</p>{/if}
    {#if kind === 'authenticator'}<p>Use this if your authenticator was lost or its setup key was exposed. Confirming a new authenticator invalidates the old one and all recovery codes, and signs out your other sessions.</p>{/if}
    {#if kind === 'passkeys'}<p>This invalidates registered passkeys and unfinished passkey registrations for this account.</p>{/if}
    {#if kind === 'one-passkey' && keys && keys.length === 0}
      <Status kind="empty">No passkeys are registered for this account.</Status>
    {:else}
    <form class="fp-form" onsubmit={save}>
      <label>Local sign-in name<input bind:value={login} autocomplete="username" maxlength="128" readonly={kind === 'one-passkey' && !!keys} required></label>
      {#if kind !== 'one-passkey' || keys}
      {#if kind === 'one-passkey' && keys}
        <label>Passkey to remove
          <select bind:value={keyId} required>
            <option value="">Select a passkey</option>
            {#each keys as key (key.id)}
              <option value={key.id}>{key.enrolledAt ? new Date(key.enrolledAt).toLocaleString() : 'Earlier passkey'} · {key.id.slice(-8)}</option>
            {/each}
          </select>
        </label>
      {/if}
      <label>Current password<input bind:value={password} type="password" autocomplete="current-password" maxlength="512" required></label>
      {#if kind === 'authenticator'}
        <label>Authenticator code or recovery code<input bind:value={code} autocomplete="one-time-code"
          maxlength="43" pattern={'[0-9]{6}|[A-Za-z0-9_\\-]{43}'} required></label>
      {:else}
        <label>Authenticator code<input bind:value={code} autocomplete="one-time-code" inputmode="numeric"
          maxlength="6" pattern={'[0-9]{6}'} required></label>
      {/if}
      {#if kind === 'password'}
        <label>New password<input bind:value={newPassword} type="password" autocomplete="new-password"
          minlength="15" maxlength="512" required></label>
      {/if}
      {/if}
      <Button type="submit" primary disabled={busy}>
        {kind === 'one-passkey' ? (keys ? 'Verify and remove passkey' : 'List passkeys') : kind === 'recovery' ? 'Verify and replace codes' : kind === 'authenticator' ? 'Verify and set up new authenticator' : kind === 'password' ? 'Verify and change password' : 'Verify and remove passkeys'}
      </Button>
    </form>
    {/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
</style>
