<script lang="ts">
  import {administration, ApiError, type NewPublisherKey, type PublisherTrust, type TrustedPublisher} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'

  let {organization}: {organization: string} = $props()
  let catalog = $state<PublisherTrust>()
  let error = $state('')
  let message = $state('')
  let busy = $state(false)
  let keyId = $state('')
  let publisher = $state('')
  let namespace = $state('')
  let publicKey = $state('')
  let fingerprint = $state('')
  let acknowledged = $state(false)
  let opened = $state(false)
  // One pending command per change: a retry after an unconfirmed answer repeats the same request.
  let pending = $state<{kind: 'trust'; key: NewPublisherKey; revision: number; requestId: string}
    | {kind: 'revoke'; key: TrustedPublisher; revision: number; requestId: string}>()
  let scope: AbortController

  const codes: Record<string, string> = {
    KEY_FINGERPRINT_MISMATCH: 'The fingerprint does not match this key. Do not trust it until the publisher confirms both.',
    PUBLISHER_KEY_CONFLICT: 'This key, or a key with this ID, is already in the trust list.',
    PUBLISHER_UNKNOWN: 'This key is no longer in the trust list.',
    INVALID_TRUST_TRANSITION: 'This key is already revoked.',
    STALE_GENERATION: 'Publisher trust changed meanwhile. Review the current list and try again.',
    INVALID_REQUEST: 'Check the key ID, publisher, namespace and key.',
  }

  async function load(org: string, signal: AbortSignal) {
    try {
      const current = await administration.publishers(org, signal)
      if (!signal.aborted) catalog = current
    } catch (failure) {
      if (signal.aborted) return
      catalog = undefined
      error = failure instanceof ApiError && failure.status === 403
        ? 'You do not have permission to manage publisher trust. An operator grants it separately.'
        : 'Publisher trust could not be loaded.'
    }
  }

  $effect(() => {
    const org = organization
    const controller = new AbortController()
    scope = controller
    error = ''
    if (org) void load(org, controller.signal)
    return () => controller.abort()
  })

  function prepareTrust(event: SubmitEvent) {
    event.preventDefault()
    if (!catalog || busy) return
    const key: NewPublisherKey = {keyId: keyId.trim(), publisher: publisher.trim(), namespace: namespace.trim(),
      publicKey: publicKey.trim(), fingerprint: fingerprint.trim().toLowerCase()}
    if (!(pending?.kind === 'trust' && JSON.stringify(pending.key) === JSON.stringify(key))) {
      pending = {kind: 'trust', key, revision: catalog.revision, requestId: crypto.randomUUID()}
    }
    acknowledged = false
    error = ''
    message = ''
    opened = true
  }

  function prepareRevoke(key: TrustedPublisher) {
    if (!catalog || busy) return
    pending = {kind: 'revoke', key, revision: catalog.revision, requestId: crypto.randomUUID()}
    acknowledged = false
    error = ''
    message = ''
    opened = true
  }

  async function confirm() {
    if (!pending || busy || !acknowledged) return
    const org = organization
    const signal = scope.signal
    const command = pending
    busy = true
    try {
      if (command.kind === 'trust') {
        await administration.trustPublisher(org, command.key, command.revision, command.requestId, signal)
      } else {
        await administration.revokePublisher(org, command.key.keyId, command.key.fingerprint, command.revision,
          command.requestId, signal)
      }
      if (signal.aborted) return
      message = command.kind === 'trust'
        ? `Trusted ${command.key.publisher} for ${command.key.namespace}.`
        : `Revoked key ${command.key.keyId}. Plugins it signed are withdrawn.`
      if (command.kind === 'trust') { keyId = ''; publisher = ''; namespace = ''; publicKey = ''; fingerprint = '' }
      pending = undefined
      opened = false
      await load(org, signal)
      document.getElementById('publishers-heading')?.focus()
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof ApiError && [400, 401, 403, 409].includes(failure.status)) {
        pending = undefined
        error = (failure.code && codes[failure.code]) || (failure.status === 403
          ? 'You do not have permission to manage publisher trust.' : 'The change was refused. Review the current trust.')
        opened = false
        await load(org, signal)
      } else {
        error = 'The change could not be confirmed. Confirming again checks the same request.'
      }
    } finally { if (!signal.aborted) busy = false }
  }
</script>

<PageHeader title="Publishers" description="Publisher keys this installation trusts. A plugin installs only when a trusted key for its namespace signed it." />
{#if error && !opened}<Status kind="error">{error}</Status>{/if}
{#if message}<Status kind="success">{message}</Status>{/if}
{#if catalog}
  <section class="fp-panel">
    <h2 id="publishers-heading" tabindex="-1">Trusted publisher keys</h2>
    {#if catalog.publishers.length}
      <Table caption="Trusted publisher keys" columns={['Publisher', 'Namespace', 'Key fingerprint', 'Status', 'Actions']}
        rows={catalog.publishers} key={key => key.keyId}>
        {#snippet row(key)}
          <th scope="row">{key.publisher}<br><code>{key.keyId}</code></th>
          <td><code>{key.namespace}</code></td>
          <td><code class="fingerprint">{key.fingerprint}</code></td>
          <td>{key.status === 'active' ? 'Trusted' : 'Revoked'}</td>
          <td>
            {#if key.status === 'active'}
              <Button variant="destructive" disabled={busy} aria-label={`Revoke key ${key.keyId}`}
                onclick={() => prepareRevoke(key)}>Revoke</Button>
            {/if}
          </td>
        {/snippet}
      </Table>
    {:else}<Status kind="empty">No publisher keys are trusted.</Status>{/if}
  </section>
  <section class="fp-panel">
    <h2>Trust a publisher</h2>
    <p class="fp-hint">Get the key and its fingerprint from the publisher through a channel you trust, not from a
      source. The key is trusted only for the namespace you name.</p>
    <form class="fp-form" onsubmit={prepareTrust}>
      <label>Key ID <input bind:value={keyId} required maxlength="128" pattern={'[A-Za-z0-9._:\\-]+'} autocomplete="off"></label>
      <label>Publisher <input bind:value={publisher} required maxlength="128" pattern={'[A-Za-z0-9._:\\-]+'} autocomplete="off"></label>
      <label>Namespace <input bind:value={namespace} required maxlength="128" pattern={'[A-Za-z0-9_:\\-]+(\\.[A-Za-z0-9_:\\-]+)*'}
        autocomplete="off" placeholder="net.example"></label>
      <label>Public key (Ed25519, base64url)
        <input bind:value={publicKey} required minlength="43" maxlength="43" pattern={'[A-Za-z0-9_\\-]{43}'}
          autocomplete="off" spellcheck="false"></label>
      <label>Key fingerprint (SHA-256)
        <input bind:value={fingerprint} required minlength="64" maxlength="64" pattern={'[0-9a-fA-F]{64}'}
          autocomplete="off" spellcheck="false"></label>
      <Button type="submit" primary disabled={busy}>Review publisher</Button>
    </form>
  </section>
{:else if !error}
  <Status kind={organization ? 'loading' : 'empty'}>{organization ? 'Loading publisher trust…' : 'Select an organization.'}</Status>
{/if}

<Dialog bind:open={opened} title={pending?.kind === 'trust' ? 'Trust publisher' : 'Revoke publisher key'}>
  {#if pending}
    <div class="fp-form">
      {#if pending.kind === 'trust'}
        <p>Trust <strong>{pending.key.publisher}</strong> to publish plugins in namespace
          <code>{pending.key.namespace}</code>?</p>
        <p>Key fingerprint<br><code class="fingerprint">{pending.key.fingerprint}</code></p>
        <div class="warning" role="note" aria-label="Full trust warning">
          <h3>Plugins from this publisher are fully trusted</h3>
          <p>Installed plugins run with full trust: their pages run in the Shell with your session, and their
            services act with the permissions administrators approve. FuzzyPeanut does not isolate a plugin from the
            data it is given. Trust only a publisher you would let administer this installation.</p>
        </div>
        <label><input type="checkbox" bind:checked={acknowledged}> I compared the fingerprint with the publisher's and
          accept that plugins from this publisher are fully trusted</label>
      {:else}
        <p>Revoke key <code>{pending.key.keyId}</code> of <strong>{pending.key.publisher}</strong>?</p>
        <p>Key fingerprint<br><code class="fingerprint">{pending.key.fingerprint}</code></p>
        <p>Packages signed by this key can no longer be installed, and installed plugins it signed are withdrawn in
          every organization. A revoked key cannot be trusted again.</p>
        <label><input type="checkbox" bind:checked={acknowledged}> I understand plugins signed by this key are withdrawn</label>
      {/if}
      {#if error}<Status kind="error">{error}</Status>{/if}
      <div class="fp-actions">
        <Button primary disabled={busy || !acknowledged} onclick={confirm}>
          {pending.kind === 'trust' ? 'Trust publisher' : 'Revoke key'}</Button>
      </div>
    </div>
  {/if}
</Dialog>

<style>
  code { overflow-wrap: anywhere; }
  .fingerprint { font-family: monospace; word-break: break-all; }
  .warning { border-inline-start: .25rem solid var(--fp-color-danger); padding-inline-start: .75rem; }
  .warning h3 { margin: 0 0 .25rem; font-size: 1rem; }
</style>
