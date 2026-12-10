// R2 minimal bidirectional channel: request id, send, reply correlation,
// dedupe, and explicit sent / replied / failed / unknown states.
//
// Hardening rules (R2.1):
//  - a transport exception can never leave a permanent, unexplained "sending":
//    it becomes "unknown" (we cannot prove the message was not sent);
//  - persistence failures before the transport call abort the send with
//    STATE_PERSIST_FAILED and no external effect;
//  - a persistence failure after an accepted send downgrades the status to
//    "unknown" (PERSIST_AFTER_ACCEPT); on restart a persisted "sending" is
//    recovered as "unknown" (RECOVERED_SENDING_ON_RESTART);
//  - audit failures never change the send outcome;
//  - corrupt or incomplete state refuses to start (STATE_CORRUPT), it is never
//    treated as an empty queue.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from './identity.js'
import { assertTransport } from './adapters/contract.js'

export const CHANNEL_STATE_VERSION = 'r2-channel-2'
export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$/
export const COMMAND_STATUSES = Object.freeze(['sending', 'sent', 'replied', 'failed', 'unknown'])

export class ChannelError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ChannelError'
    this.code = code
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Normalise whatever the transport produced into one classification.
 *  - transport returned {kind:'accepted'}            -> accepted
 *  - transport returned {kind:'rejected', code}      -> rejected (provably not sent)
 *  - transport returned {kind:'timeout'}             -> timeout
 *  - transport THREW                                 -> exception (cannot prove not sent)
 *  - anything else                                   -> unknown
 */
export function classifyTransportResult(input) {
  if (!input) return Object.freeze({ kind: 'unknown', code: 'EMPTY_RESULT' })
  if (input.kind === 'threw') {
    return Object.freeze({ kind: 'exception', code: input.error?.code ?? 'TRANSPORT_THREW' })
  }
  const value = input.value ?? input
  const kind = value?.kind
  if (kind === 'accepted') return Object.freeze({ kind: 'accepted', code: null })
  if (kind === 'rejected') return Object.freeze({ kind: 'rejected', code: value.code ?? 'TRANSPORT_REJECTED' })
  if (kind === 'timeout') return Object.freeze({ kind: 'timeout', code: value.code ?? 'TIMEOUT' })
  return Object.freeze({ kind: 'unknown', code: value?.code ?? (typeof kind === 'string' ? kind : 'UNKNOWN') })
}

function assertCommandShape(command, requestId) {
  if (!command || typeof command !== 'object') throw new ChannelError('STATE_CORRUPT', `command ${requestId} is not an object`)
  if (!COMMAND_STATUSES.includes(command.status)) {
    throw new ChannelError('STATE_CORRUPT', `command ${requestId} has invalid status: ${command.status}`)
  }
  if (typeof command.conversationId !== 'string' || typeof command.text !== 'string') {
    throw new ChannelError('STATE_CORRUPT', `command ${requestId} is missing conversationId/text`)
  }
  if (typeof command.textHash !== 'string') throw new ChannelError('STATE_CORRUPT', `command ${requestId} has no textHash`)
}

export function createChannel({ stateDir, transport, now = () => Date.now(), audit = true, sleep = defaultSleep, persist = null }) {
  if (!stateDir) throw new ChannelError('STATE_DIR_REQUIRED', 'stateDir is required')
  assertTransport(transport)
  mkdirSync(stateDir, { recursive: true })
  const stateFile = join(stateDir, 'channel-state.json')
  const auditFile = join(stateDir, 'channel-audit.ndjson')
  const writeState = persist ?? ((doc) => writeFileSync(stateFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8'))
  const doc = load()
  const recovery = recover()
  const stats = { auditFailures: 0, persistFailures: 0 }
  if (recovery.recovered.length > 0) saveBestEffort()

  function load() {
    if (!existsSync(stateFile)) {
      return { version: CHANNEL_STATE_VERSION, commands: {}, replies: {}, attempts: {} }
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    } catch (error) {
      throw new ChannelError('STATE_CORRUPT', `state file is not valid JSON: ${error.message}`)
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== CHANNEL_STATE_VERSION) {
      throw new ChannelError('STATE_CORRUPT', `unsupported or missing state version: ${parsed?.version}`)
    }
    if (!parsed.commands || typeof parsed.commands !== 'object' || Array.isArray(parsed.commands)) {
      throw new ChannelError('STATE_CORRUPT', 'state.commands is missing or not an object')
    }
    if (!parsed.replies || typeof parsed.replies !== 'object' || Array.isArray(parsed.replies)) {
      throw new ChannelError('STATE_CORRUPT', 'state.replies is missing or not an object')
    }
    parsed.attempts = parsed.attempts && typeof parsed.attempts === 'object' ? parsed.attempts : {}
    for (const requestId of Object.keys(parsed.commands)) assertCommandShape(parsed.commands[requestId], requestId)
    return parsed
  }

  function recover() {
    const recovered = []
    for (const requestId of Object.keys(doc.commands)) {
      const command = doc.commands[requestId]
      if (command.status === 'replied' && !command.reply) {
        throw new ChannelError('STATE_INCONSISTENT', `command ${requestId} is replied without a reply record`)
      }
      if (command.status === 'sending') {
        command.status = 'unknown'
        command.reason = 'RECOVERED_SENDING_ON_RESTART'
        command.updatedAt = new Date(now()).toISOString()
        recovered.push(requestId)
      }
    }
    return { recovered }
  }

  function saveBestEffort() {
    try {
      writeState(doc)
      return true
    } catch (error) {
      stats.persistFailures += 1
      return false
    }
  }

  function saveStrict() {
    try {
      writeState(doc)
    } catch (error) {
      throw new ChannelError('STATE_PERSIST_FAILED', `cannot persist channel state: ${error.message}`)
    }
  }

  function auditEvent(event, data) {
    if (!audit) return
    try {
      appendFileSync(auditFile, `${JSON.stringify({ at: new Date(now()).toISOString(), event, ...data })}\n`, 'utf8')
    } catch {
      stats.auditFailures += 1
    }
  }

  function status(requestId) {
    const command = doc.commands[requestId]
    if (!command) return Object.freeze({ found: false, requestId })
    return Object.freeze({
      found: true,
      requestId,
      conversationId: command.conversationId,
      status: command.status,
      reason: command.reason ?? null,
      attempt: command.attempt,
      attemptOf: command.attemptOf,
      reply: command.reply,
      send: command.send,
      updatedAt: command.updatedAt,
    })
  }

  function list() {
    return Object.keys(doc.commands)
      .sort()
      .map((id) => status(id))
  }

  async function send({ requestId, conversationId, text, attemptOf = null }) {
    if (!REQUEST_ID_RE.test(String(requestId ?? ''))) {
      throw new ChannelError('REQUEST_ID_INVALID', 'requestId must be 8-64 chars of [A-Za-z0-9._:-]')
    }
    if (typeof conversationId !== 'string' || conversationId.trim() === '') {
      throw new ChannelError('CONVERSATION_REQUIRED', 'conversationId is required')
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw new ChannelError('TEXT_REQUIRED', 'text is required')
    }
    const existing = doc.commands[requestId]
    if (existing) {
      if (existing.status === 'replied') return Object.freeze({ accepted: false, code: 'DUPLICATE_REPLIED', requestId })
      if (existing.status === 'sending' || existing.status === 'sent') {
        return Object.freeze({ accepted: false, code: 'DUPLICATE_IN_FLIGHT', requestId })
      }
      if (existing.status === 'failed') return Object.freeze({ accepted: false, code: 'DUPLICATE_FAILED', requestId })
      if (existing.status === 'unknown') {
        auditEvent('resend-refused', { requestId })
        return Object.freeze({ accepted: false, code: 'UNKNOWN_NO_RESEND', requestId })
      }
      throw new ChannelError('COMMAND_STATE_INVALID', `unexpected command status: ${existing.status}`)
    }
    let attempt = 1
    if (attemptOf) {
      const previous = doc.commands[attemptOf]
      if (!previous) return Object.freeze({ accepted: false, code: 'ATTEMPT_OF_UNKNOWN_REQUEST', attemptOf })
      if (previous.status !== 'unknown' && previous.status !== 'failed') {
        return Object.freeze({ accepted: false, code: 'ATTEMPT_OF_NOT_UNKNOWN', attemptOf })
      }
      if (previous.nextAttemptId && previous.nextAttemptId !== requestId) {
        return Object.freeze({ accepted: false, code: 'ATTEMPT_ALREADY_LINKED', attemptOf })
      }
      previous.nextAttemptId = requestId
      previous.updatedAt = new Date(now()).toISOString()
      attempt = (previous.attempt ?? 1) + 1
      auditEvent('new-attempt', { requestId, attemptOf, attempt })
    }
    const command = {
      requestId,
      conversationId,
      text,
      textHash: sha256(text),
      status: 'sending',
      reason: null,
      attempt,
      attemptOf,
      createdAt: new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
      send: null,
      reply: null,
    }
    doc.commands[requestId] = command
    try {
      saveStrict()
    } catch (error) {
      // No external effect yet: forget the command instead of leaving "sending".
      delete doc.commands[requestId]
      if (attemptOf && doc.commands[attemptOf]) delete doc.commands[attemptOf].nextAttemptId
      throw error
    }

    let raw
    try {
      raw = { kind: 'returned', value: await transport.send({ requestId, conversationId, text }) }
    } catch (error) {
      raw = { kind: 'threw', error }
    }
    const classification = classifyTransportResult(raw)
    command.send = { kind: classification.kind, code: classification.code, at: new Date(now()).toISOString() }
    if (classification.kind === 'accepted') {
      command.status = 'sent'
      if (!saveBestEffort()) {
        command.status = 'unknown'
        command.reason = 'PERSIST_AFTER_ACCEPT'
        command.send.persisted = false
        saveBestEffort()
      }
      auditEvent('send-accepted', { requestId, attempt })
    } else if (classification.kind === 'rejected') {
      command.status = 'failed'
      command.reason = 'TRANSPORT_REJECTED'
      command.updatedAt = new Date(now()).toISOString()
      saveBestEffort()
      auditEvent('send-rejected', { requestId, attempt, code: classification.code })
    } else {
      command.status = 'unknown'
      command.reason = classification.kind === 'timeout'
        ? 'TRANSPORT_TIMEOUT'
        : classification.kind === 'exception'
          ? 'TRANSPORT_EXCEPTION'
          : 'TRANSPORT_UNKNOWN'
      command.updatedAt = new Date(now()).toISOString()
      saveBestEffort()
      auditEvent('send-unknown', { requestId, attempt, kind: classification.kind, code: classification.code })
    }
    command.updatedAt = new Date(now()).toISOString()
    saveBestEffort()
    return Object.freeze({
      accepted: true,
      requestId,
      status: command.status,
      reason: command.reason,
      attempt,
      send: command.send,
    })
  }

  async function awaitReply({ requestId, timeoutMs = 5000, pollMs = 100, advance = 0 }) {
    const command = doc.commands[requestId]
    if (!command) return Object.freeze({ ok: false, code: 'REQUEST_NOT_FOUND', requestId })
    if (command.status === 'unknown') return Object.freeze({ ok: false, code: 'OUTCOME_UNKNOWN', requestId })
    if (command.status === 'failed') return Object.freeze({ ok: false, code: 'SEND_FAILED', requestId })
    if (command.status === 'replied') {
      return Object.freeze({ ok: true, requestId, reply: command.reply, status: 'replied' })
    }
    if (command.status !== 'sent') return Object.freeze({ ok: false, code: 'REQUEST_IN_FLIGHT', requestId })
    const clock = typeof transport.now === 'function' ? () => transport.now() : now
    const deadline = clock() + timeoutMs
    while (clock() <= deadline) {
      if (advance > 0 && typeof transport.advance === 'function') transport.advance(advance)
      const replies = await transport.listReplies(command.conversationId)
      for (const reply of replies) {
        if (doc.replies[reply.id]) continue
        if (reply.requestId !== requestId) {
          doc.replies[reply.id] = { status: 'mismatch', requestId: reply.requestId, at: new Date(now()).toISOString() }
          saveBestEffort()
          auditEvent('reply-mismatch', { requestId, replyId: reply.id, repliedTo: reply.requestId })
          continue
        }
        doc.replies[reply.id] = { status: 'accepted', requestId, at: new Date(now()).toISOString() }
        command.status = 'replied'
        command.reason = null
        command.reply = { id: reply.id, text: reply.text, at: new Date(now()).toISOString() }
        command.repliedAt = command.reply.at
        command.updatedAt = command.reply.at
        saveBestEffort()
        auditEvent('reply-accepted', { requestId, replyId: reply.id })
        return Object.freeze({ ok: true, requestId, reply: command.reply, status: 'replied' })
      }
      if (clock() > deadline) break
      if (pollMs > 0 && advance === 0) await sleep(pollMs)
      else if (advance === 0) await sleep(0)
    }
    auditEvent('reply-timeout', { requestId })
    return Object.freeze({ ok: false, code: 'NO_REPLY', requestId, status: command.status })
  }

  function replyStats() {
    const values = Object.keys(doc.replies).map((id) => doc.replies[id].status)
    return {
      accepted: values.filter((v) => v === 'accepted').length,
      rejected: values.filter((v) => v === 'mismatch').length,
    }
  }

  return Object.freeze({
    send,
    awaitReply,
    status,
    list,
    replyStats,
    recovery,
    stats,
    stateDir,
    auditFile,
  })
}
