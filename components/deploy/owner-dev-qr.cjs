const {readFileSync} = require('node:fs')
const QRCode = require('qrcode')

async function render() {
  const seed = readFileSync('/run/enrollment-key', 'utf8').trim()
  if (!/^[A-Z2-7]{32}$/.test(seed)) throw new Error('Invalid enrollment key')
  const query = new URLSearchParams({secret:seed, issuer:'FuzzyPeanut'})
  const code = await QRCode.toString(`otpauth://totp/FuzzyPeanut:owner-admin?${query}`, {
    type:'terminal', small:true, errorCorrectionLevel:'M'
  })
  process.stdout.write(code)
}

render().catch(() => {
  process.stderr.write('Could not render the local owner enrollment QR.\n')
  process.exitCode = 1
})
