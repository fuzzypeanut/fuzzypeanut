<script lang="ts">
  // PRD 0041: on an installation without fp_auth, an invitation is accepted by signing in at the installation's
  // identity provider. The callback binds that identity to the invited account and signs it in.
  import {onMount} from 'svelte'
  import {localSession} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {onexit, initialToken = ''}: {onexit: () => void; initialToken?: string} = $props()
  let token = $state(initialToken)
  let busy = $state(false)
  let error = $state('')

  async function accept(event?: SubmitEvent) {
    event?.preventDefault()
    if (busy) return
    busy = true
    error = ''
    try {
      const {authorizationUrl} = await localSession.acceptInvitation(token.trim())
      window.location.assign(authorizationUrl)
    } catch {
      error = 'The invitation could not be opened. Check the code and try again.'
      busy = false
    }
  }

  // An invitation link opens the identity provider directly.
  onMount(() => { if (initialToken) void accept() })
</script>

<section class="fp-signin">
  <PageHeader title="Accept an invitation"
    description="Sign in with your identity provider to accept the invitation from your administrator. The account it was issued for becomes yours." />
  <div class="fp-panel">
    {#if error}<Status kind="error">{error}</Status>{/if}
    <form class="fp-form" onsubmit={accept}>
      <label>Invitation code <input bind:value={token} autocomplete="off" required maxlength="43"
        pattern={'[A-Za-z0-9_\-]{43}'}></label>
      <Button primary type="submit" disabled={busy}>{busy ? 'Opening your identity provider…' : 'Continue with your identity provider'}</Button>
      <Button disabled={busy} onclick={onexit}>Back to sign in</Button>
    </form>
  </div>
</section>
