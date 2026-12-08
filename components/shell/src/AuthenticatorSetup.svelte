<script lang="ts">
  import QRCode from 'qrcode'

  let {seed}: {seed:string} = $props()
  let canvas = $state<HTMLCanvasElement>()
  let unavailable = $state(false)

  $effect(() => {
    const target = canvas
    if (!target) return
    let active = true
    const query = new URLSearchParams({secret:seed,issuer:'FuzzyPeanut'})
    void QRCode.toCanvas(target,`otpauth://totp/FuzzyPeanut:Local%20account?${query}`,{
      width:224,margin:4,errorCorrectionLevel:'M'
    }).catch(() => { if (active) unavailable = true })
    return () => { active = false }
  })
</script>

<p>Open your authenticator app, choose to add an account, and scan this code. Then enter the six-digit code from the app below.</p>
{#if unavailable}
  <p>The QR code is unavailable. Use the setup key below.</p>
{:else}
  <canvas bind:this={canvas} role="img" aria-label="Scan to set up your authenticator"></canvas>
{/if}
<details>
  <summary>Enter the setup key manually</summary>
  <p>Choose a time-based account with six digits and a 30-second interval.</p>
  <label>Authenticator setup key <input value={seed} readonly autocomplete="off"></label>
</details>

<style>
  canvas { display:block; max-inline-size:100%; block-size:auto; }
</style>
