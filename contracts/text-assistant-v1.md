# Text assistant 1.0

Contract for [PRD 0103](../prds/Todo/0103-ai-capability.md): how a member hands a text to the assistant and gets a proposal back. It is the sister of the [content picker](content-picker-v1.md): the Shell opens a page of the provider in a dialog of its own. The provider is the application that offers [`fp.ai.text-generation`](services/fp.ai.text-generation-1.0.0.openapi.json) and is selected for the organization. All parts are optional additions to the mount context 1.

## For the host

```ts
textAssistant?: {
  /** Opens the assistant with a text of the member. Null if there is no proposal. */
  open(pluginId: string, request: {text: string; use: 'replace' | 'insert'}, options?: {signal?: AbortSignal}):
    Promise<{text: string} | null>
}
```

- The manifest consumes `fp.ai.text-generation` with `"providers": "one"` and `"optional": true`. The host finds the provider with `services.providers('fp.ai.text-generation', 1)` and shows its command only if there is one. It names no model, address or key.
- `textAssistant` is absent if the Shell does not offer it. The host then shows no command.
- Only a click or key press of the member may start `open`. The Shell checks `navigator.userActivation.isActive` when it is called, before it waits for anything. One dialog is open at a time, that of the content picker included. A second call and one without the member are refused with a `NotAllowedError`.
- `text` is what the member selected, and nothing else: no title, no names, and no surrounding text. A text outside the [rules](#both-texts) is refused with a `TypeError` before a dialog opens.
- `use` only names the button in the dialog: Replace or Insert.
- The result is untrusted text. The host puts it in as plain text, never as markup, as an ordinary change of this member that can be undone. It checks the member's right to change the place as for every change.
- The host remembers the place itself. If the place was changed in the meantime, it changes nothing and offers the text for copying.
- The operations for the window are marked `x-fp-browser: provider`, so `services.request` refuses them to the host with `OPERATION_UNKNOWN`. Only `/destinations` is open there, for a page that requests a grant.
- The Administrative Shell never offers `textAssistant`.

## For the provider

The Shell mounts the provider's ordinary module with a mount context of its own, at the location `/text-assistant`, and with one more field:

```ts
textRequest?: {
  interface: 'fp.ai.text-generation'; major: 1
  /** The application that opened the dialog, as the Shell knows it. */
  application: {pluginId: string; name: string}
  text: string
  use: 'replace' | 'insert'
  finish(result: {text: string}): void
  cancel(): void
}
```

- `navigate` returns false, and `actions`, `action`, `content`, `services` and `textAssistant` are absent. `request` works for the provider's own routes. For an answer in pieces the module uses `fetch` with the signal of the mount, the header `X-FP-Organization` and `redirect: 'error'`.
- A link can open the location too. Without `textRequest` the provider shows its start page and sends nothing.
- **Opening the window sends the text nowhere.** The window first shows the exact text that will go, the connection's name, its host and model, whether it is inside or outside, and whether it belongs to the organization or to the member. The button that sends names the destination. An outside connection needs a confirmation once for each revision.
- The window sends only after a click or key press of the member on that button. It never starts by itself, repeats by itself or takes another connection by itself.
- The answer appears as plain text. Nothing in it is a link, is loaded or is run. **Stop** ends the request at once. An answer without its last event, or one that was cut, stopped or failed, is marked as incomplete.
- **Replace and Insert are offered only for an answer that ended with `complete`.** Any other answer can only be copied, so that half an answer never takes the place of the member's text.
- `finish` is called only by the member's click on Replace or Insert, which are `button` elements outside of any shadow root. The call stands directly in the click handler, before any `await` or timer. Later calls are ignored.
- The text and the answer stand in no address, history entry, storage of the browser or log.

## What the Shell does

1. It reads the list of providers for this member again and takes the plugin ID, version, name and module from it. A provider that is not in the list is refused.
2. Loading, the title with the provider's name, the close button, Escape, the page behind and the return of the focus work as in the content picker.
3. It takes the plugin ID and the name of the application that opened the dialog from its own data, never from the host. It shows the name in the dialog, outside the provider's area.
4. It hands over the text once, in memory. It writes neither the text nor the result into a log, an address or a storage.
5. It accepts `finish` only while the browser delivers a trusted click on a `button` in the provider's area. Enter and Space on a button make such a click too. Any other call is ignored, with a warning in the console. So a result needs a click of its own, also with a faulty provider: during the click on Send there is no answer yet. The Shell cannot tell which button it was, so a provider that shows the answer already can still give it with a click on another button. The result is an object with exactly one field `text`, which follows the rules below. Anything else counts as a failure of the provider: the dialog says so, and the host gets null when it is closed.
6. It ends the provider's signal and unmounts it after the result, after closing, when the host is unmounted, at sign-out, when the member changes the organization and when the catalog no longer has the provider, also while the provider only does not answer. Only the first result counts. Ending the signal ends a running request.

### Both texts

1 to 65,536 bytes in UTF-8, no control characters (U+0000 to U+001F and U+007F to U+009F) except line feed and tab, and no lone surrogates. The host turns other line ends into line feeds first. A text without a line feed is one paragraph, and the provider asks the model for one paragraph in return; a host that can hold only one turns line feeds of an answer into spaces. Characters that change the direction of text are allowed, because ordinary text uses them. The window shows each text in an area of its own, so that they do not change what stands around it, and makes them visible in both, as well as other invisible characters such as zero-width and tag characters. It may leave out the ones that ordinary writing needs, if each stands alone in its usual place: a joiner or non-joiner between two letters, with their marks, of a script that joins letters, a joiner or a variation selector (U+FE0F) in a picture character or keycap, and a soft hyphen between two letters.

## What this does not protect

Every application that a member opens shares the page and the session with the Shell. The window, the name of the application and the administrator's list of applications prevent mistakes. They are no barrier against a hostile application that was admitted: it could call the provider itself, or read what is typed. The application's name that reaches the provider's server is therefore a statement of the browser, not a proof, and records call it that. Work without a member is different: there the platform proves which application calls.
