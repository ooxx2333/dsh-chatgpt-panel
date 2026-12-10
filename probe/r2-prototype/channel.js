// R2 minimal bidirectional channel: request id, send, reply correlation,
// dedupe, and explicit sent / replied / unknown states.
//
// Rules encoded here (see ARCHITECTURE.md):
//  - one requestId executes at most once; a duplicate returns DUPLICATE_*;
//  - a reply is accepted only when it carries the same requestId; a reply with
//    another requestId is recorded as a mismatch and never completes this one;
//  - send timeout / transport failure => status "unknown";
//    an "unknown" request is never resent automatically;
//    a new attempt needs a NEW requestId linked to the unkjnown one (attemptOf),
//    and such a link is recorded once;
//  - waiting for a reply never changes the state to "replied" without a reply.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from './identity.js'

export const CHANNEL_STATE_VERSION = 'r2-channel-1'
export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$/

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

export function createChannel({ stateDir, transport, now = () => Date.now(), audit = true, sleep = defaultSleep }) {
  if (!stateDir) throw new ChannelError('STATE_DIR_REQUIRED', 'stateDir is required')
  if (!transport || typeof transport.send !== 'function' || typeof transport.listReplies !== 'function') {
    throw new ChannelError('TRANSPORT_REQUIRED', 'transport must implement send() and listReplies()')
  }
  mkdirSync(stateDir, { recursive: true })
  const stateFile = join(stateDir, 'channel-state.json')
  const auditFile = join(stateDir, 'channel-audit.ndjson')
  const doc = load()

  function load() {
    if (!existsSync(stateFile)) {
      return { version: CHANNEL_STATE_VERSION, commands: {}, replies: {}, attempts: {} }
    }
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (parsed.version !== CHANNEL_STATE_VERSION) {
      throw new ChannelError('STATE_VERSION_UNSUPPORTED', `unsupported channel state version: ${parsed.version}`)
    }
    return parsed
  }

  function save() {
    writeFileSync(stateFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  }

  function auditEvent(event, data) {
    if (!audit) return
    appendFileSync(auditFile, `${JSON.stringify({ at: new Date(now()).toISOString(), event, ...data })}\n`, 'utf8')
  }

  function status(requestId) {
    const command = doc.commands[requestId]
    if (!command) return Object.freeze({ found: false, requestId })
    return Object.freeze({
      found: true,
      requestId,
      conversationId: command.conversationId,
      status: command.status,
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
      if (previous.status !== 'unknown') return Object.freeze({ accepted: false, code: 'ATTEMPT_OF_NOT_UNKNOWN', attemptOf })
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
      attempt,
      attemptOf,
      createdAt: new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
      send: null,
      reply: null,
    }
    doc.commands[requestId] = command
    if (attemptOf) doc.attempts[requestId] = { attemptOf, attempt }
    save()

    const result = await transport.send({ requestId, conversationId, text })
    command.send = { kind: result?.kind ?? 'error', at: new Date(now()).toISOString() }
    if (result?.kind === 'accepted') {
      command.status = 'sent'
      auditEvent('send-accepted', { requestId, attempt })
    } else {
      command.status = 'unknown'
      command.updatedAt = new Date(now()).toISOString()
      auditEvent('send-unknown', { requestId, attempt, kind: command.send.kind })
    }
    command.updatedAt = new Date(now()).toISOString()
    save()
    return Object.freeze({ accepted: true, requestId, status: command.status, attempt, send: command.send })
  }

  async function awaitReply({ requestId, timeoutMs = 5000, pollMs = 100, advance = 0 }) {
    const command = doc.commands[requestId]
    if (!command) return Object.freeze({ ok: false, code: 'REQUEST_NOT_FOUND', requestId })
    if (command.status === 'unknown') return Object.freeze({ ok: false, code: 'OUTCOME_UNKNOWN', requestId })
    if (command.status === 'replied') {
      return Object.freeze({ ok: true, requestId, reply: command.reply, status: 'replied' })
    }
    if (command.status !== 'sent') return Object.freeze({ ok: false, code: 'REQUEST_NOT_SENT', requestId })
    const clock = typeof transport.now === 'function' ? () => transport.now() : now
    const deadline = clock() + timeoutMs
    while (clock() <= deadline) {
      if (advance > 0 && typeof transport.advance === 'function') transport.advance(advance)
      const replies = await transport.listReplies(command.conversationId)
      for (const reply of replies) {
        if (doc.replies[reply.id]) continue
        if (reply.requestId !== requestId) {
          doc.replies[reply.id] = { status: 'mismatch', requestId: reply.requestId, at: new Date(now()).toISOString() }
          save()
          auditEvent('reply-mismatch', { requestId, replyId: reply.id, repliedTo: reply.requestId })
          continue
        }
        doc.replies[reply.id] = { status: 'accepted', requestId, at: new Date(now()).toISOString() }
        command.status = 'replied'
        command.reply = { id: reply.id, text: reply.text, at: new Date(now()).toISOString() }
        command.repliedAt = command.reply.at
        command.updatedAt = command.reply.at
        save()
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

  return Object.freeze({ send, awaitReply, status, list, replyStats, stateDir, auditFile })
}
