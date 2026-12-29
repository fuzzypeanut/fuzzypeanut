<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'

  type Step = {view: string, action: string, text: string}
  let {accounts, plugins, certificatesExpireAt, open}: {
    accounts: boolean, plugins: boolean, certificatesExpireAt?: string, open: (view: string) => void
  } = $props()
  // As the installer's commands do (suite.sh, certificate_days).
  const expiry = $derived(certificatesExpireAt ? new Date(certificatesExpireAt) : undefined)
  const due = $derived(!!expiry && expiry.getTime() - Date.now() < 35 * 86_400_000)
  const steps: Step[] = $derived([
    ...(accounts ? [{view: 'accounts', action: 'Manage accounts',
      text: 'Create an account for each person and issue a one-hour enrollment invitation.'}] : []),
    {view: 'members', action: 'Membership', text: 'Add each enrolled account to the organization.'},
    {view: 'groups', action: 'Groups',
      text: 'Add accounts to groups. In a complete-suite installation, members of the members group can open every application and share with each other.'},
    {view: 'access', action: 'Application access', text: 'Give individual accounts additional roles or entitlements.'},
    {view: 'organization', action: 'Organization profile', text: 'Set the name people see for this organization.'},
    ...(plugins ? [{view: 'plugins', action: 'Manage plugins', text: 'Review, enable or disable installed applications.'}] : []),
  ])
</script>

<PageHeader title="Overview" description="Set up who can use this installation and what they can open." />
{#if due && expiry}
  <Status kind="error">
    <p>The certificates of this installation expire on {expiry.toLocaleDateString(undefined, {dateStyle: 'long'})}. After that, nobody can sign in or open an application.</p>
    <p>To renew them, run this on the server. FuzzyPeanut restarts and is unavailable for a few minutes.</p>
    <p><code>bash tools/installer/suite.sh reissue-certificates</code></p>
  </Status>
{/if}
<section class="fp-panel" aria-labelledby="getting-started-heading">
  <h2 id="getting-started-heading">Getting started</h2>
  <ol class="fp-steps">
    {#each steps as step (step.view)}
      <li><p>{step.text}</p><Button onclick={() => open(step.view)}>{step.action}</Button></li>
    {/each}
  </ol>
</section>

<style>
  .fp-steps { display: grid; gap: var(--fp-space-3, 0.75rem); margin: 0; padding-inline-start: 1.25rem; }
  .fp-steps li p { margin: 0 0 var(--fp-space-1, 0.25rem); }
</style>
