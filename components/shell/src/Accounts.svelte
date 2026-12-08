<script lang="ts">
  import {onDestroy} from 'svelte'
  import {administration, ApiError, type ManagedAccount} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {enrollmentAvailable = false,roleAdministrationAvailable = false}:
    {enrollmentAvailable?: boolean;roleAdministrationAvailable?: boolean} = $props()
  let input = $state('')
  let account = $state<ManagedAccount>()
  let error = $state('')
  let message = $state('')
  let busy = $state(false)
  let open = $state(false)
  let roleOpen = $state(false)
  let roleLogin = $state('')
  let rolePassword = $state('')
  let roleCode = $state('')
  let roleRequestId = ''
  let requestId = ''
  let displayName = $state('')
  let createdId = $state('')
  let invitation = $state<{token: string; expiresAt: string}>()
  let inviteRequest: {accountId: string; token: string; id: string} | undefined
  let creation: {displayName: string; requestId: string} | undefined
  const scope = new AbortController()
  onDestroy(() => scope.abort())

  async function create(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    const name = displayName.trim()
    if (!name) return
    if (creation?.displayName !== name) creation = {displayName: name, requestId: crypto.randomUUID()}
    busy = true
    account = undefined
    invitation = undefined
    error = ''
    message = ''
    createdId = ''
    try {
      const saved = await administration.createAccount(name, creation.requestId, scope.signal)
      createdId = saved.accountId
      input = saved.accountId
      displayName = ''
      creation = undefined
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        creation = undefined
        error = failure.status === 403 ? 'Installation account administrator access is required.'
          : 'The account could not be created.'
      } else {
        error = 'Creation could not be confirmed. Resubmitting the same name checks the same request.'
      }
    } finally { busy = false }
  }

  async function lookup(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    busy = true
    account = undefined
    invitation = undefined
    error = ''
    message = ''
    try {
      account = await administration.account(input, scope.signal)
    } catch (failure) {
      if (scope.signal.aborted) return
      error = failure instanceof ApiError && failure.status === 403
        ? 'Installation account administrator access is required.'
        : failure instanceof ApiError && failure.status === 404
          ? 'No account has that ID.'
          : 'Account status could not be loaded.'
    } finally { busy = false }
  }

  async function invite() {
    if (!account?.enrollmentEligible || busy) return
    const accountId = account.accountId
    if (inviteRequest?.accountId !== accountId) {
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      const token = btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
      inviteRequest = {accountId,token,id:crypto.randomUUID()}
    }
    busy = true
    error = ''
    try {
      const result = await administration.inviteAccount(accountId,inviteRequest.token,inviteRequest.id,scope.signal)
      invitation = {token:inviteRequest.token,expiresAt:result.expiresAt}
      inviteRequest = undefined
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,404,409].includes(failure.status)) {
        inviteRequest = undefined
        error = 'The invitation could not be issued for this account.'
      } else {
        error = 'Issuance could not be confirmed. Try again to check the same invitation request.'
      }
    } finally { busy = false }
  }

  function prepare() {
    requestId = crypto.randomUUID()
    error = ''
    message = ''
    open = true
  }

  async function changeStatus() {
    if (!account || account.protected || busy) return
    busy = true
    error = ''
    try {
      const saved = await administration.setAccountStatus(account.accountId, !account.enabled,
        account.revision, requestId, scope.signal)
      account = {...saved, protected: false}
      message = saved.enabled ? 'Account restored.' : 'Account suspended.'
      open = false
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && [400,401,403,409].includes(failure.status)) {
        account = undefined
        open = false
        error = 'The change was rejected. Look up the account again to review its current status and recovery options.'
      } else {
        error = 'The change could not be confirmed. Retrying checks the same request.'
      }
    } finally { busy = false }
  }

  function prepareRole() {
    roleRequestId = crypto.randomUUID()
    error = ''
    message = ''
    roleLogin = ''
    rolePassword = ''
    roleCode = ''
    roleOpen = true
  }

  async function changeRole(event: SubmitEvent) {
    event.preventDefault()
    if (!account?.administratorRevision || !account.canManageAdministrators || account.operatorManaged || busy) return
    const assigned = !account.protected
    busy = true
    error = ''
    try {
      const result = await administration.changeAccountAdministrator({
        accountId:account.accountId,assigned,login:roleLogin,password:rolePassword,code:roleCode
      },account.administratorRevision,roleRequestId,scope.signal)
      if (scope.signal.aborted) return
      account = {...account,...result}
      message = assigned ? 'Account administrator appointed.' : 'Account administrator removed.'
      roleOpen = false
    } catch (failure) {
      if (scope.signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        roleOpen = false
        account = undefined
        error = 'The role change conflicted with current account state. Look up the account again.'
      } else {
        error = 'The role change could not be confirmed. Verify your current local administrator credentials and use a fresh code.'
      }
    } finally {
      rolePassword = ''
      roleCode = ''
      busy = false
    }
  }

  $effect(() => { if (!roleOpen) { rolePassword = ''; roleCode = '' } })
</script>

<PageHeader title="Manage accounts" description="Look up a platform account by its canonical ID." />
<section class="fp-panel">
  <h2>Create an account</h2>
  <form class="fp-form" onsubmit={create}>
    <label>Account display name
      <input bind:value={displayName} maxlength="160" required disabled={busy}>
    </label>
    <Button type="submit" disabled={busy || !displayName.trim()}>Create account</Button>
  </form>
  {#if createdId}
    <Status kind="success">Created account {createdId}. Sign-in requires enrollment.</Status>
  {/if}
</section>
<section class="fp-panel">
  <form class="fp-form" onsubmit={lookup}>
    <label>Account ID
      <input bind:value={input} maxlength="36" required disabled={busy}
        pattern={'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'}>
    </label>
    <Button type="submit" disabled={busy}>Look up account</Button>
  </form>
</section>
{#if error && !open && !roleOpen}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if account}
  <section class="fp-panel">
    <h2>Account status</h2>
    <p>{account.accountId}</p>
    <p>{account.enabled ? 'Active' : 'Suspended'}</p>
    {#if account.protected}
      {#if account.operatorManaged}<p>This administrator account is managed through the installation operator.</p>
      {:else}<p>This account is an installation account administrator.</p>{/if}
    {:else}
      <Button disabled={busy} onclick={prepare}>{account.enabled ? 'Suspend account' : 'Restore account'}</Button>
    {/if}
    {#if roleAdministrationAvailable && account.canManageAdministrators && !account.operatorManaged
        && account.administratorRevision && (account.protected || account.administratorEligible)}
      <Button disabled={busy} onclick={prepareRole}>
        {account.protected ? 'Remove account administrator' : 'Appoint account administrator'}
      </Button>
    {/if}
    {#if enrollmentAvailable && account.enrollmentEligible && !invitation}
      <Button disabled={busy} onclick={invite}>Issue enrollment invitation</Button>
    {/if}
    {#if invitation}
      <p>Share this code privately with the account holder. It expires at
        <time datetime={invitation.expiresAt}>{new Date(invitation.expiresAt).toLocaleTimeString()}</time>.
      </p>
      <label>Enrollment invitation code <input value={invitation.token} readonly autocomplete="off"></label>
      <Button onclick={() => invitation = undefined}>Hide invitation</Button>
    {/if}
  </section>
{/if}

<Dialog bind:open title={account?.enabled ? 'Suspend account' : 'Restore account'}>
  {#if account}
    <p>{account.enabled ? 'Suspend access and invalidate all current sessions for' : 'Restore sign-in access for'} {account.accountId}?</p>
    {#if error}<Status kind="error">{error}</Status>{/if}
    <Button primary disabled={busy} onclick={changeStatus}>{account.enabled ? 'Confirm suspension' : 'Confirm restoration'}</Button>
  {/if}
</Dialog>

<Dialog bind:open={roleOpen} title={account?.protected ? 'Remove account administrator' : 'Appoint account administrator'}>
  {#if account}
    <p>{account.protected ? 'Withdraw installation account administration from' : 'Grant installation account administration to'} {account.accountId}?</p>
    <form class="fp-form" onsubmit={changeRole}>
      <label>Administrator sign-in name <input bind:value={roleLogin} maxlength="128" autocomplete="username" required></label>
      <label>Administrator password <input bind:value={rolePassword} type="password" maxlength="512" autocomplete="current-password" required></label>
      <label>Administrator authenticator code <input bind:value={roleCode} inputmode="numeric" maxlength="6"
        autocomplete="one-time-code" pattern={'[0-9]{6}'} required></label>
      <Button type="submit" primary disabled={busy}>Confirm administrator change</Button>
    </form>
    {#if error}<Status kind="error">{error}</Status>{/if}
  {/if}
</Dialog>
