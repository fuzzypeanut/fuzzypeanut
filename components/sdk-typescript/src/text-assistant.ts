/** The dialog that takes a text and gives a proposal back (contracts/text-assistant-v1.md). */
export const assistantInterface = 'fp.ai.text-generation' as const
export const assistantMajor = 1 as const
/** Of a text, in UTF-8, in both directions. */
export const assistantTextBytes = 65_536

export type AssistantUse = 'replace' | 'insert'
export interface AssistantRequest { text: string; use: AssistantUse }
export interface AssistantResult { text: string }

// Control characters except the line feed and the tab, and halves of a character.
const forbidden = /[\0-\x08\x0b-\x1f\x7f-\x9f]|\p{Cs}/u

/** Whether the dialog takes this text, in either direction. */
export function isAssistantText(value: unknown): value is string {
  // A character has at least one byte, so a long text need not be measured.
  return typeof value === 'string' && value.length > 0 && value.length <= assistantTextBytes && !forbidden.test(value) &&
    new TextEncoder().encode(value).length <= assistantTextBytes
}

/** The same text with line feeds as line ends, as the dialog takes it. */
export function assistantLines(text: string): string {
  return text.replace(/\r\n?|[\x85\p{Zl}\p{Zp}]/gu, '\n')
}
