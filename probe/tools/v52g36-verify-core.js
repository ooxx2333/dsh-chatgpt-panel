// V5.2-G3.6.1: pure acceptance evaluation for the controlled deployment.
//
// The CLI (v52g36-verify.mjs) only collects facts (one GET /v5/status, one GET
// of a guaranteed-absent path, file reads, and a read-only Windows probe). All
// judging lives here so the 24-item acceptance list can be tested against
// temporary directories and mock state without a Host.
//
// Windows-only facts (process start time, port ownership, junction metadata,
// directory hash) come from v52g36-host-probe.ps1 and are passed in as
// `hostFacts`; every check names the evidence source it used.
//
// Nothing in this module mutates state or performs I/O.

export const EXPECTED_ROUTES = [
  '/plugins/dsh-chatgpt-bridge-probe/report',
  '/plugins/dsh-chatgpt-bridge-probe/v5/run',
  '/plugins/dsh-chatgpt-bridge-probe/v5/next',
  '/plugins/dsh-chatgpt-bridge-probe/v5/start',
  '/plugins/dsh-chatgpt-bridge-probe/v5/renew',
  '/plugins/dsh-chatgpt-bridge-probe/v5/result',
  '/plugins/dsh-chatgpt-bridge-probe/v5/state',
  '/plugins/dsh-chatgpt-bridge-probe/v5/status',
  '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel',
]

export const STATUS_BASE_FIELDS = [
  'ok',
  'name',
  'version',
  'build',
  'hostLoaded',
  'pid',
  'at',
  'claimed',
  'audit',
  'commands',
  'channel',
  'results',
  'identity',
]

const stable = (value) => {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

export const same = (a, b) => stable(a) === stable(b)

// Compare the state-directory file set by name AND sha256, in both directions.
// Iterating only the files that exist now would miss deletions.
export function compareStateFiles(beforeFiles = [], nowFiles = [], exclude = ['v51-queue.json']) {
  const skip = new Set(exclude)
  const before = new Map((beforeFiles ?? []).filter((entry) => !skip.has(entry.name)).map((entry) => [entry.name, entry.sha256]))
  const now = new Map((nowFiles ?? []).filter((entry) => !skip.has(entry.name)).map((entry) => [entry.name, entry.sha256]))
  const added = [...now.keys()].filter((name) => !before.has(name))
  const removed = [...before.keys()].filter((name) => !now.has(name))
  const changed = [...now.keys()].filter((name) => before.has(name) && before.get(name) !== now.get(name))
  return { added, removed, changed, ok: added.length + removed.length + changed.length === 0 }
}

// Recognise the one state transition the queue is allowed to make on its own:
// Host start never resumes pending work; it turns a claimed/sending command
// into outcome_unknown and locks the channel as `host-restart`.
export function describeQueueRecovery(beforeQueue, afterQueue) {
  if (!beforeQueue || !afterQueue) return null
  if (beforeQueue.version !== afterQueue.version) return null
  const beforeCommands = beforeQueue.commands ?? []
  const afterCommands = afterQueue.commands ?? []
  if (beforeCommands.length !== afterCommands.length) return null
  const changes = []
  for (let index = 0; index < beforeCommands.length; index += 1) {
    const before = beforeCommands[index]
    const after = afterCommands[index]
    if (before.id !== after.id) return null
    if (same(before, after)) continue
    const wasRunning = ['claimed', 'sending'].includes(before.status)
    if (!(wasRunning && after.status === 'outcome_unknown')) return null
    changes.push({ id: before.id, from: before.status, to: after.status })
  }
  if (changes.length === 0) return null
  const channelBefore = beforeQueue.channel ?? {}
  const channelAfter = afterQueue.channel ?? {}
  const channelIsRecovery = channelAfter.locked === true && channelAfter.reason === 'host-restart'
  const channelWasOpen = channelBefore.locked !== true
  if (!(channelIsRecovery && channelWasOpen)) return null
  const beforeAudit = (beforeQueue.audit ?? []).length
  const afterAudit = afterQueue.audit ?? []
  const recoveryEntry = afterAudit.slice(beforeAudit).some((entry) => entry.type === 'host-restart-recovery')
  if (!recoveryEntry) return null
  return { changes, channel: { from: channelBefore, to: channelAfter }, audit: afterAudit.slice(beforeAudit) }
}

// Route table of the loaded module. HTTP probing of NEXT/START/RENEW/RESULT/
// RELEASE would have side effects (claim, write, unlock audit), so presence is
// proven from the source that the identity hash attests to, plus two safe GETs.
export function checkRoutesSource(source) {
  if (typeof source !== 'string' || source.length === 0) return { ok: false, detail: 'probe/index.js unreadable' }
  const missing = []
  for (const route of EXPECTED_ROUTES) {
    const literal = `'${route}'`
    const constant = source.split('\n').find((line) => line.trim().startsWith('const ') && line.includes(literal) && /=\s*'\/plugins\/dsh-chatgpt-bridge-probe/.test(line))
    if (!constant) {
      missing.push(route)
      continue
    }
    const name = constant.trim().slice('const '.length).split('=')[0].trim()
    if (!new RegExp(`path:\\s*${name.replace(/[$]/g, '\\$')}\\b`).test(source)) missing.push(route)
  }
  return { ok: missing.length === 0, detail: `routes=${EXPECTED_ROUTES.length} missing=${missing.join(',') || 'none'}` }
}

export function evaluate(input = {}) {
  const checks = []
  const add = (id, ok, detail, evidence = 'http') => checks.push({ id, ok, detail, evidence })

  const before = input.before ?? null
  const status = input.status ?? null
  const body = status ?? {}
  const hostFacts = input.hostFacts ?? null
  const stateNow = input.stateNow ?? { files: [], queue: null, queueSha256: null }
  const expect = input.expect ?? {}

  if (!before || typeof before !== 'object') {
    return finalise([{ id: 'before-snapshot', ok: false, detail: 'pre-deployment snapshot missing', evidence: 'file' }], { blocked: true })
  }

  const beforeBody = before.status?.body ?? {}
  const identity = body.identity

  add('status-http', input.statusHttp === 200, `HTTP ${input.statusHttp ?? 'no response'}`, 'http')
  add('status-ok', body.ok === true && body.name === 'chatgpt-bridge-probe', `ok=${body.ok} name=${body.name}`)
  add('host-loaded', body.hostLoaded === true, `hostLoaded=${body.hostLoaded}`)
  add('version-build', body.version === expect.version && body.build === expect.version, `version=${body.version} build=${body.build} expected=${expect.version}`)
  add('status-shape', STATUS_BASE_FIELDS.every((field) => body[field] !== undefined), `missing=${STATUS_BASE_FIELDS.filter((field) => body[field] === undefined).join(',') || 'none'}`)

  add('identity-present', identity !== undefined && identity !== null, identity ? 'present' : 'absent')
  add('identity-valid', identity?.valid === true, `valid=${identity?.valid}`)
  add('identity-reason', identity?.reason === 'ok', `reason=${identity?.reason}`)
  add('identity-consistent', identity?.verification?.consistent === true, `consistent=${identity?.verification?.consistent}`)
  add('identity-method', identity?.verification?.method === 'hash-bracket-dynamic-import', `method=${identity?.verification?.method}`)
  add('identity-source-commit', identity?.sourceCommit === expect.sourceCommit, `sourceCommit=${identity?.sourceCommit} expected=${expect.sourceCommit}`)
  if (expect.generatedAt) {
    add('identity-generated-at', identity?.generatedAt === expect.generatedAt, `generatedAt=${identity?.generatedAt} expected=${expect.generatedAt}`)
  }

  const files = identity?.files && typeof identity.files === 'object' ? Object.entries(identity.files) : []
  const mismatched = files.filter(([, entry]) => entry?.match !== true).map(([name]) => name)
  add('identity-files-match', files.length === 12 && mismatched.length === 0, `files=${files.length} mismatched=${mismatched.join(',') || 'none'}`)
  add('identity-files-count', files.length === 12, `files=${files.length} expected=12`)
  add('identity-has-load-probe', files.some(([name]) => name === 'load-probe.js'), `has load-probe=${files.some(([name]) => name === 'load-probe.js')}`)

  const audit = body.audit
  add('audit-present', audit !== undefined && audit !== null && typeof audit === 'object', audit ? 'present' : 'absent')
  add('audit-shape', audit?.windowMs === 60000 && audit?.maxPerWindow === 30 && audit?.clockValid === true, `windowMs=${audit?.windowMs} max=${audit?.maxPerWindow} clockValid=${audit?.clockValid}`)

  add('pid-changed', typeof body.pid === 'number' && typeof beforeBody.pid === 'number' && body.pid !== beforeBody.pid, `before=${beforeBody.pid} after=${body.pid}`)

  // The Windows probe must be bound to the process that actually answered
  // /v5/status. Using before.host.process.pid (the old process) would silently
  // describe the wrong process, so a missing/mismatched probe is a failure, not
  // a skipped check.
  const probePid = hostFacts?.process?.pid ?? null
  add('host-facts-present', !!hostFacts && typeof hostFacts.process?.pid === 'number' && Array.isArray(hostFacts.listeners) && !!hostFacts.junction, hostFacts ? `process.pid=${probePid} listeners=${hostFacts.listeners?.length ?? 'none'} junction=${hostFacts.junction?.linkType ?? 'none'}` : 'host facts missing', 'windows-probe')
  add('host-process-pid-match', typeof probePid === 'number' && probePid === body.pid, `probePid=${probePid} statusPid=${body.pid}`, 'windows-probe')
  if (expect.explicitPid !== undefined && expect.explicitPid !== null) {
    add('explicit-pid-match', Number(expect.explicitPid) === body.pid, `--pid=${expect.explicitPid} statusPid=${body.pid}`, 'cli')
  }
  add('start-time-changed', !!hostFacts?.process?.startTime && !!before.host?.process?.startTime && hostFacts.process.startTime !== before.host.process.startTime, `before=${before.host?.process?.startTime} after=${hostFacts?.process?.startTime}`, 'windows-probe')
  add('port-owner', portOwnedBy(input.statusPort, body.pid, hostFacts), `port=${input.statusPort} expectedPid=${body.pid} listeners=${JSON.stringify(hostFacts?.listeners ?? null)}`, 'windows-probe')
  add('status-at-newer', typeof body.at === 'string' && typeof before.takenAt === 'string' && body.at > before.takenAt, `at=${body.at} beforeTakenAt=${before.takenAt}`)

  add('channel-locked', body.channel?.locked === true && body.channel?.reason === 'host-restart', `channel=${JSON.stringify(body.channel)}`)
  add('channel-unchanged', same(body.channel, beforeBody.channel), `before=${JSON.stringify(beforeBody.channel)} after=${JSON.stringify(body.channel)}`)
  add('commands-unchanged', same(body.commands, beforeBody.commands), `before=${JSON.stringify(beforeBody.commands)} after=${JSON.stringify(body.commands)}`)
  add('results-unchanged', same(body.results, beforeBody.results), `before=${JSON.stringify(beforeBody.results)} after=${JSON.stringify(body.results)}`)

  const fileSet = compareStateFiles(before.state?.files ?? [], stateNow.files ?? [])
  add('state-files-set', fileSet.ok, `added=${fileSet.added.join(',') || 'none'} removed=${fileSet.removed.join(',') || 'none'} changed=${fileSet.changed.join(',') || 'none'}`, 'file')
  add('state-queue-present', stateNow.queue !== null && stateNow.queue !== undefined, stateNow.queue ? 'parsed' : 'missing', 'file')

  const beforeQueueFile = (before.state?.files ?? []).find((entry) => entry.name === 'v51-queue.json')
  const queueByteSame = !!beforeQueueFile && !!stateNow.queueSha256 && beforeQueueFile.sha256 === stateNow.queueSha256
  if (queueByteSame) {
    add('state-queue-unchanged', true, 'byte-identical', 'file')
  } else {
    const recovery = describeQueueRecovery(before.state?.queue, stateNow.queue)
    if (recovery) {
      checks.push({
        id: 'state-queue-recovery-candidate',
        ok: false,
        manualReview: true,
        detail: `recognised host-restart recovery ${JSON.stringify(recovery.changes)}; review required, never auto-pass`,
        evidence: 'file',
      })
    } else {
      add('state-queue-unchanged', false, 'queue bytes changed and no recognised recovery transition', 'file')
    }
  }

  const junction = hostFacts?.junction
  add('junction-type', junction?.linkType === 'Junction', `linkType=${junction?.linkType}`, 'windows-probe')
  add('junction-target', !!expect.deployDir && junction?.target === expect.deployDir, `target=${junction?.target} expected=${expect.deployDir}`, 'windows-probe')
  add('deploy-dir-hash', !!expect.deployHash && hostFacts?.deployDir?.hash === expect.deployHash, `hash=${hostFacts?.deployDir?.hash ?? 'n/a'} expected=${expect.deployHash ?? 'n/a'}`, 'windows-probe')

  const routes = checkRoutesSource(input.probeSource)
  add('routes-source', routes.ok, `${routes.detail}; static evidence, safe GET /v5/status + 404 probe only`, 'source')
  add('route-404-unregistered', input.route404Status === 404, `absent path -> HTTP ${input.route404Status ?? 'no response'}`, 'http')

  if (input.logScan) {
    const matches = input.logScan.matches ?? []
    add('log-new-errors', matches.length === 0, `newBytes=${input.logScan.newBytes} matches=${matches.slice(0, 3).join(' | ') || 'none'}`, 'file')
  } else {
    checks.push({ id: 'log-new-errors', ok: 'na', detail: 'no --log path supplied; Host log not discoverable from the plugin', evidence: 'file' })
  }

  return finalise(checks, {})
}

function portOwnedBy(port, pid, hostFacts) {
  if (!port) return false
  const listeners = hostFacts?.listeners ?? []
  return listeners.some((entry) => Number(entry.port) === Number(port) && Number(entry.pid) === Number(pid))
}

function finalise(checks, { blocked = false } = {}) {
  const failed = checks.filter((entry) => entry.ok === false)
  const manualReview = failed.filter((entry) => entry.manualReview === true)
  const notApplicable = checks.filter((entry) => entry.ok === 'na')
  const passed = checks.filter((entry) => entry.ok === true).length
  let verdict = 'PASS'
  if (blocked) verdict = 'BLOCKED'
  else if (manualReview.length > 0) verdict = 'REVIEW_REQUIRED'
  else if (failed.length > 0) verdict = 'FAIL'
  else if (notApplicable.length > 0) verdict = 'PASS_WITH_LIMITATIONS'
  return {
    verdict,
    passed,
    failed: failed.length,
    notApplicable: notApplicable.length,
    total: checks.length,
    manualReview: manualReview.map((entry) => entry.id),
    checks,
  }
}
