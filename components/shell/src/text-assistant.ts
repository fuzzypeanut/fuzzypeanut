import {isAssistantText, type AssistantRequest, type AssistantResult} from '../../sdk-typescript/src/text-assistant'
export {assistantInterface, assistantMajor} from '../../sdk-typescript/src/text-assistant'
export type {AssistantRequest, AssistantResult} from '../../sdk-typescript/src/text-assistant'

/** Handing a text to the assistant and taking its proposal (contracts/text-assistant-v1.md). */

/** What the host asks, copied. A TypeError for anything that the contract does not allow. */
export function readRequest(value: unknown): AssistantRequest {
  const {text, use} = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  if (!isAssistantText(text) || use !== 'replace' && use !== 'insert') throw new TypeError('The assistant cannot take this text')
  return Object.freeze({text, use})
}

/** The provider's module is not trusted to keep the contract. Undefined for anything that is no proposal. */
export function readResult(value: unknown): AssistantResult | undefined {
  try {
    if (!value || typeof value !== 'object' || Object.keys(value).join() !== 'text') return
    const {text} = value as Record<string, unknown>
    if (isAssistantText(text)) return Object.freeze({text})
  } catch { /* a getter that throws */ }
}
