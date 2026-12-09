import { readFileSync } from 'node:fs'

const norm = (p) => p.replaceAll('\\', '/')
const load = (f) => JSON.parse(readFileSync(f, 'utf8'))
const list = (o) => (Array.isArray(o) ? o : o.files || [])

const oldPlugin = list(load('docs/probe/evidence/V5.2-G3.6.3/plugin-files.json'))
  .map((x) => ({ p: norm(x.path || x.file || x.name), s: x.sha256 || x.sha }))
const newPlugin = load('docs/probe/V5.2-G3.6.6-T1-SNAPSHOT.json')
  .deploy.files.map((x) => ({ p: norm(x.path), s: x.sha256 }))

const mapOld = new Map(oldPlugin.map((x) => [x.p, x.s]))
const changed = newPlugin.filter((x) => mapOld.get(x.p) !== x.s).map((x) => x.p)
const removed = oldPlugin.filter((x) => !newPlugin.some((y) => y.p === x.p)).map((x) => x.p)
const added = newPlugin.filter((x) => !mapOld.has(x.p)).map((x) => x.p)

console.log(`plugin old=${oldPlugin.length} new=${newPlugin.length}`)
console.log(`plugin changed=${changed.length} removed=${removed.length} added=${added.length}`)
console.log('changed sample:', changed.slice(0, 5))

const oldState = list(load('docs/probe/evidence/V5.2-G3.6.3/state-files.json'))
  .map((x) => ({ p: norm(x.name || x.path), s: x.sha256 || x.sha, size: x.size, mtime: x.mtime }))
const newState = load('docs/probe/V5.2-G3.6.6-T1-SNAPSHOT.json')
  .state.files.map((x) => ({ p: x.name, s: x.sha256, size: x.size, mtime: x.mtime }))

const m2 = new Map(oldState.map((x) => [x.p, x]))
const sChanged = newState.filter((x) => m2.get(x.p)?.s !== x.s).map((x) => ({ name: x.p, old: m2.get(x.p)?.s.slice(0, 12), now: x.s.slice(0, 12), oldSize: m2.get(x.p)?.size, nowSize: x.size }))
const sRemoved = oldState.filter((x) => !newState.some((y) => y.p === x.p)).map((x) => x.p)

console.log(`state old=${oldState.length} new=${newState.length} changed=${sChanged.length} removed=${sRemoved.length}`)
console.log(JSON.stringify(sChanged, null, 2))
console.log('state removed:', sRemoved)
