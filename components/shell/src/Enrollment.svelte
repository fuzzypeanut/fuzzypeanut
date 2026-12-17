<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError,localSession} from '../../sdk-typescript/src/index'
  import AuthenticatorSetup from './AuthenticatorSetup.svelte'
  import Button from '../../design-system/src/Button.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {onexit, initialToken = ''}: {onexit: () => void; initialToken?: string} = $props()
  let token = $state(initialToken)
  let setup = $state<Awaited<ReturnType<typeof localSession.prepareEnrollment>>>()
  let login = $state('')
  let password = $state('')
  let code = $state('')
  let saved = $state(false)
  let done = $state(false)
  let busy = $state(false)
  let error = $state('')
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function prepare(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    busy = true
    error = ''
    try { setup = await localSession.prepareEnrollment(token.trim(),scope.signal) }
    catch (failure) {
      if (!scope.signal.aborted) {
        error = failure instanceof ApiError && failure.status === 409
          ? 'This invitation has already been used. Sign in with the credential you enrolled.'
          : 'The invitation could not be opened. Check the code and its expiration.'
      }
    } finally { busy = false }
  }

  async function finish(event: SubmitEvent) {
    event.preventDefault()
    if (!setup || !saved || busy) return
    busy = true
    error = ''
    try {
      await localSession.finishEnrollment({token:token.trim(),setupToken:setup.setupToken,login,password,code},scope.signal)
      setup = undefined
      token = ''
      done = true
    } catch (failure) {
      if (!scope.signal.aborted) {
        error = failure instanceof ApiError && failure.status === 409
          ? 'Choose a different sign-in name. If you already finished enrollment, return to sign in.'
          : failure instanceof ApiError && failure.code === 'SETUP_EXPIRED'
            ? 'Setup expired. Reopen your invitation to start again.'
            : 'Enrollment could not be confirmed. Check your authenticator code and try again.'
      }
    } finally {
      password = ''
      code = ''
      busy = false
    }
  }
</script>

<section class="fp-signin">
  <PageHeader title="Enroll a local account"
    description="Use the invitation code from your administrator to set up new sign-in credentials, after an account is created for you, you are invited to an organization, or your authenticator is reset." />
  <div class="fp-panel">
    {#if error}<Status kind="error">{error}</Status>{/if}
    {#if done}
      <Status kind="success">Enrollment complete. Sign in with your new credentials. You can add a passkey from your account after you sign in.</Status>
    {:else if setup}
      <AuthenticatorSetup seed={setup.seed} />
      <p>Save the recovery codes before you finish. Each code works once.</p>
      <ul aria-label="Enrollment recovery codes">
        {#each setup.recoveryCodes as replacement (replacement)}<li><code>{replacement}</code></li>{/each}
      </ul>
      <form class="fp-form" onsubmit={finish}>
        <label>Choose a sign-in name <input bind:value={login} autocomplete="username" required maxlength="128"
          pattern={'[a-z0-9][a-z0-9._\u005C-]*'}></label>
        <label>Choose a password <input bind:value={password} type="password" autocomplete="new-password"
          required minlength="15" maxlength="512"></label>
        <label>Authenticator verification code <input bind:value={code} inputmode="numeric"
          autocomplete="one-time-code" required maxlength="6" pattern={'[0-9]{6}'}></label>
        <label><input type="checkbox" bind:checked={saved} required> I saved the recovery codes</label>
        <Button type="submit" primary disabled={busy || !saved}>Finish enrollment</Button>
      </form>
    {:else}
      <form class="fp-form" onsubmit={prepare}>
        <label>Invitation code <input bind:value={token} type="password" autocomplete="off" required maxlength="43"></label>
        <Button type="submit" primary disabled={busy}>Open invitation</Button>
      </form>
    {/if}
    <Button onclick={onexit} disabled={busy}>Return to sign in</Button>
  </div>
</section>

<style>
  code { overflow-wrap: anywhere; }
</style>
