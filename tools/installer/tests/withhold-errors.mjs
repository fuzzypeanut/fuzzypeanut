// Loaded with node --import before every script of the test browser (browser.sh). CI logs are public. What a script prints,
// and an uncaught error, appear without what the test typed (Playwright repeats it as fill("...")), without the invitation
// of an enrollment link, without the cookies and credentials of an API request, whose headers Playwright lists when it
// fails, and without the passwords, seeds and tokens of a JSON answer. An uncaught error still ends the script with exit
// code 1. withhold-error-test.sh checks it with every script.
import {writeSync} from 'node:fs'
import {inspect} from 'node:util'

const clean = text => text
  .replace(/\b(fill|type|pressSequentially|insertText)\("[^\n]*/g, '$1([withheld])')
  .replace(/((?:#|%23)invitation(?:=|%3D))[^\s"'`<>)\]]+/gi, '$1[withheld]')
  .replace(/((?:cookie|authorization):)[^\n]*/gi, '$1 [withheld]')
  .replace(/(\b(?:password|seed|secret|token|setupToken)\\?["']?\s*:\s*\\?["'`])[^"'`\\\n]*/gi, '$1[withheld]')

for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write
  stream.write = (chunk, ...rest) => write.call(stream, clean(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()), ...rest)
}
process.on('uncaughtException', error => {
  writeSync(2, clean(inspect(error)) + '\n')
  process.exit(1)
})
