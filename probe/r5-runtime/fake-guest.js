// R5 fake guest: an in-memory page that follows the same three-call contract as
// the V5 client, so the chain can be tested without a WebView.

export function createFakeGuest({ turns = [], onSubmit, snapshotTransform } = {}) {
  const state = {
    turns: turns.map((turn) => ({
      turnKey: turn.turnKey,
      user: turn.user ? { text: turn.user.text ?? '' } : null,
      assistant: turn.assistant
        ? { id: turn.assistant.id ?? null, final: turn.assistant.final === true, streaming: turn.assistant.streaming === true, textLength: turn.assistant.textLength ?? 0 }
        : null,
    })),
    inserted: null,
    submits: 0,
    inserts: 0,
  }

  let nextTurn = state.turns.length

  function snapshot() {
    const users = []
    const assistants = []
    state.turns.forEach((turn, index) => {
      if (turn.user) {
        users.push({ index, turnKey: turn.turnKey ?? null, text: turn.user.text, textLength: turn.user.text.length })
      }
      if (turn.assistant) {
        assistants.push({ index, turnKey: turn.turnKey ?? null, id: turn.assistant.id, final: turn.assistant.final, streaming: turn.assistant.streaming, textLength: turn.assistant.textLength })
      }
    })
    const base = { userCount: users.length, assistantCount: assistants.length, users, assistants }
    return snapshotTransform ? snapshotTransform(base) : base
  }

  const guest = {
    state,
    snapshot: async () => snapshot(),
    insert: async (text) => {
      if (state.inserted !== null) throw new Error('COMPOSER_NOT_EMPTY')
      state.inserts += 1
      state.inserted = text
    },
    submit: async () => {
      if (state.inserted === null) throw new Error('COMPOSER_EMPTY')
      const text = state.inserted
      state.inserted = null
      state.submits += 1
      if (onSubmit) return onSubmit({ guest, text, snapshot, appendTurn, state })
      appendTurn({ turnKey: `tk-${nextTurn}`, text })
    },
    appendTurn,
    snapshotNow: snapshot,
  }

  function appendTurn({ turnKey, text, assistant, user }) {
    const index = nextTurn
    nextTurn += 1
    const turn = {
      turnKey: turnKey ?? `tk-${index}`,
      user: user === null ? null : { text: text ?? user?.text ?? '' },
      assistant: assistant === null ? null : { id: assistant?.id ?? `asst-${index}`, final: assistant?.final !== false, streaming: assistant?.streaming === true, textLength: assistant?.textLength ?? 0 },
    }
    state.turns.push(turn)
    return turn
  }

  return guest
}
