// Transport adapter contract for R2.
//
// The prototype does not implement a real WebView adapter. This file defines
// the smallest interface an adapter must satisfy so the same channel semantics
// can later be attached to the existing V5 client (see WEBVIEW-ADAPTER.md).
export const SEND_KINDS = Object.freeze(['accepted', 'rejected', 'timeout', 'unknown'])

export class AdapterContractError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AdapterContractError'
    this.code = code
  }
}

export function assertTransport(transport, label = 'transport') {
  if (!transport || typeof transport !== 'object') {
    throw new AdapterContractError('ADAPTER_CONTRACT_INVALID', `${label} must be an object`)
  }
  for (const name of ['send', 'listReplies']) {
    if (typeof transport[name] !== 'function') {
      throw new AdapterContractError('ADAPTER_CONTRACT_INVALID', `${label}.${name}() is required`)
    }
  }
  if (transport.now !== undefined && typeof transport.now !== 'function') {
    throw new AdapterContractError('ADAPTER_CONTRACT_INVALID', `${label}.now must be a function when present`)
  }
  if (transport.advance !== undefined && typeof transport.advance !== 'function') {
    throw new AdapterContractError('ADAPTER_CONTRACT_INVALID', `${label}.advance must be a function when present`)
  }
  return true
}

export function assertSendResult(result, label = 'transport.send()') {
  if (!result || typeof result !== 'object') {
    throw new AdapterContractError('ADAPTER_RESULT_INVALID', `${label} must return an object`)
  }
  if (!SEND_KINDS.includes(result.kind)) {
    throw new AdapterContractError('ADAPTER_RESULT_INVALID', `${label} returned unsupported kind: ${result.kind}`)
  }
  if (result.kind === 'rejected' && (typeof result.code !== 'string' || result.code.length === 0)) {
    throw new AdapterContractError('ADAPTER_RESULT_INVALID', `${label} returned rejected without a code`)
  }
  return true
}

export function assertReplyShape(reply, label = 'transport.listReplies()') {
  if (!reply || typeof reply !== 'object') {
    throw new AdapterContractError('ADAPTER_REPLY_INVALID', `${label} must return objects`)
  }
  for (const key of ['id', 'requestId', 'conversationId']) {
    if (typeof reply[key] !== 'string' || reply[key].length === 0) {
      throw new AdapterContractError('ADAPTER_REPLY_INVALID', `${label} item has no ${key}`)
    }
  }
  if (typeof reply.text !== 'string') {
    throw new AdapterContractError('ADAPTER_REPLY_INVALID', `${label} item has no text`)
  }
  return true
}
