// Pure analysis of one or more sanitized R6.1 DOM scans.
//
// Everything here works on the *sanitized* output of `domScan()` — hashes,
// counts and attribute names only. It never sees message text, drafts, titles
// or raw URLs, so it is safe to run and store as evidence.

function safeArray(value) {
  return Array.isArray(value) ? value : []
}

function turnKeyStats(scan) {
  const turns = safeArray(scan.turns)
  const keys = turns.map((turn) => turn && turn.keyHash).filter((key) => typeof key === 'string' && key.length > 0)
  const duplicates = []
  const seen = new Set()
  for (const key of keys) {
    if (seen.has(key)) duplicates.push(key)
    seen.add(key)
  }
  return {
    turns: turns.length,
    withKey: keys.length,
    distinct: seen.size,
    duplicates: duplicates.length,
  }
}

export function analyzeScans(scans) {
  const list = safeArray(scans).filter((scan) => scan && typeof scan === 'object')
  const limitations = []
  if (list.length === 0) {
    return {
      observed: false,
      scans: 0,
      verdicts: null,
      limitations: ['no scan available'],
    }
  }

  const perScan = list.map((scan, index) => {
    const counts = scan.counts && typeof scan.counts === 'object' ? scan.counts : {}
    const cross = scan.crossCheck && typeof scan.crossCheck === 'object' ? scan.crossCheck : {}
    const keys = turnKeyStats(scan)
    const turns = safeArray(scan.turns)
    return {
      index,
      at: typeof scan.at === 'string' ? scan.at : null,
      pathKind: typeof scan.pathKind === 'string' ? scan.pathKind : null,
      turns: keys.turns,
      turnsWithKey: keys.withKey,
      distinctTurnKeys: keys.distinct,
      duplicateTurnKeys: keys.duplicates,
      users: Number(counts.users) || 0,
      assistants: Number(counts.assistants) || 0,
      finals: Number(counts.finals) || 0,
      streaming: Number(counts.streaming) || 0,
      turnsWithUserAndAssistant: Number(cross.turnsWithUserAndAssistant) || 0,
      turnsWithMultipleAssistants: Number(cross.turnsWithMultipleAssistants) || 0,
      turnsWithoutUser: Number(cross.turnsWithoutUser) || 0,
      turnsWithoutAssistant: Number(cross.turnsWithoutAssistant) || 0,
      usersWithoutTurn: Number(cross.usersWithoutTurn) || 0,
      assistantsWithoutTurn: Number(cross.assistantsWithoutTurn) || 0,
      composer: Number(counts.composer) || 0,
      loginButton: Number(counts.loginButton) || 0,
      turnList: turns.map((turn) => ({
        i: turn && turn.i,
        keyHash: turn && typeof turn.keyHash === 'string' ? turn.keyHash : null,
        users: Number(turn && turn.users) || 0,
        assistants: Number(turn && turn.assistants) || 0,
        finals: Number(turn && turn.finals) || 0,
      })),
    }
  })

  const usable = perScan.filter((scan) => scan.turns > 0)
  if (usable.length === 0) limitations.push('no [data-turn-key] nodes in any scan')
  if (perScan.some((scan) => scan.turns > 0 && scan.turnsWithKey < scan.turns)) {
    limitations.push('some turn nodes carry no readabble data-turn-key value')
  }
  if (perScan.some((scan) => scan.assistants > 0 && scan.assistantsWithoutTurn > 0)) {
    limitations.push('some assistant nodes are outside any turn ancestor')
  }
  if (perScan.some((scan) => scan.users > 0 && scan.usersWithoutTurn > 0)) {
    limitations.push('some user nodes are outside any turn ancestor')
  }
  if (list.length < 2) limitations.push('remount stability needs at least two scans')

  const present = usable.length > 0
  const shared = usable.some((scan) => scan.turnsWithUserAndAssistant > 0)
  const distinct =
    present &&
    perScan
      .filter((scan) => scan.turns > 0)
      .every((scan) => scan.duplicateTurnKeys === 0 && scan.turnsWithKey === scan.turns)
  const multiAssistant = usable.reduce((sum, scan) => sum + scan.turnsWithMultipleAssistants, 0)

  let remount = 'unknown'
  if (list.length >= 2) {
    const withTurns = perScan.filter((scan) => scan.turns > 0)
    if (withTurns.length < 2) {
      remount = 'unknown'
    } else {
      const keySets = withTurns.map((scan) => scan.turnList.map((turn) => turn.keyHash).join('|'))
      remount = keySets.every((value) => value === keySets[0]) ? 'stable' : 'changed'
    }
  }

  return {
    observed: present,
    scans: list.length,
    verdicts: {
      // Presence of the attribute is one thing; a non-empty readable value is
      // what the adapter actually needs.
      dataTurnKeyAttributeObserved: present,
      dataTurnKeyAlwaysReadable: present && perScan.every((scan) => scan.turns === 0 || scan.turnsWithKey === scan.turns),
      userAndAssistantShareTurn: shared,
      turnKeysDistinctAcrossTurns: distinct,
      turnsWithMultipleAssistants: multiAssistant,
      remountStability: remount,
    },
    perScan,
    limitations,
  }
}
