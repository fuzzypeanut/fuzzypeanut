# Content picker 1.0

Contract for [PRD 0101](../prds/Todo/0101-insert-content.md): how a member chooses content of another application and opens its source. The content itself is read through the interface `fp.content.provider`. Both parts are optional additions to the mount context 1.

## For the host

```ts
content?: {
  /** Opens the picker of a provider in a dialog of the Shell. Null if the member closes it. */
  pick(pluginId: string, options?: {signal?: AbortSignal}): Promise<{reference: string; name: string; live: boolean} | null>
  /** Leaves this application and opens the source of a reference. */
  open(pluginId: string, reference: string): Promise<boolean>
}
```

- The function is absent if the Shell does not offer it. The host then shows no command for it.
- `pluginId` comes from the list of providers. The host names no address, version, title or location.
- Only a click or key press of the member may start `pick` and `open`. The Shell checks `navigator.userActivation.isActive` when it is called, before it waits for anything. Loading a document never opens a picker or a source. One dialog is open at a time, and a second call is refused.
- The plugin ID and the reference of `open` come from a stored document, so another member may have written both. The Shell reads the providers again and answers false for one that is not in the list.
- Before the host inserts a fixed copy, it shows the name and says who will see it and the name. If the copy is `outdated`, the host also says that the values are old and may hold content that was removed since. The same holds for Refresh. A live element stores neither the name nor the description from the provider.
- The Administrative Shell never offers `content`, because it runs no module of an application.

## For the provider

The Shell mounts the provider's ordinary module with a mount context of its own, at the location `/content-picker` or `/content-source`, and with one more field:

```ts
contentPicker?: {interface: 'fp.content.provider'; major: 1; choose(choice: {reference: string; name: string; live: boolean}): void; cancel(): void}
contentSource?: {reference: string}
```

- In the picker, `navigate` returns false, and `actions`, `action`, `content` and `services` are absent. So the provider cannot take the member out of an unsaved document.
- A link can open the two locations too. Without `contentPicker` or `contentSource` the provider shows its start page and does nothing else.
- The picker shows only what this member may read. It changes nothing except that it can store the result for the choice. Opening a source changes nothing.
- `live` says whether the provider keeps the content of this reference current for every member with access. If not, the host offers only a fixed copy.
- The provider is not told which application asks.
- The reference of `contentSource` is untrusted input. The provider checks the member's access as for every request. The Shell hands it over once in memory. It stands in no address, history entry or log. It is bound to the organization, the member and the plugin, and is dropped at sign-out and at any other navigation.

## What the Shell does

1. It reads the list of providers for this member again and takes the plugin ID, version, name and module from it. A provider that is not in the list is refused.
2. It loads the module as it loads every application, with the same integrity check and policy.
3. The dialog has the provider's name from the Registry in its title, outside the provider's area. A close button of the Shell and Escape always work. The page behind it is inert, and focus returns to where it was.
4. It accepts `choose` only after a trusted click or key press inside the dialog since the dialog opened. The activation need not last until then, because storing a result can take longer. It checks the choice: exactly two texts and a boolean, the reference with 1 to 512 characters of `A-Z a-z 0-9 . _ : ~ -`, the name with 1 to 200 characters without control characters and characters that change the direction of text. Anything else counts as no choice.
5. It ends the provider's signal and unmounts it after the choice, after closing, when the host is unmounted, at sign-out, when the member changes the organization and when the catalog no longer has the provider, also while the provider only does not answer. Only the first choice counts.
6. The host gets the reference, the name and `live`, and nothing else. The Shell writes none of them into a log.

## What this does not protect

A module of an application shares the page and the session of the member with the Shell. That is so today for every application that a member opens, and only admitted packages are loaded. The picker adds that the modules of two applications are on one page at the same time. The provider's request function is its own and adds only its own route, but this is no barrier against a hostile module that was admitted. The host therefore checks all content as untrusted, and the picker is loaded only when a member asks for it.
