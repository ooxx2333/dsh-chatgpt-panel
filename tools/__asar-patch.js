// Builds a patched copy of DSH's app.asar:
//  - lib/main.js is moved to app.asar.unpacked (so it can be edited freely)
//  - window.open is allowed to open a real popup for permitted navigations
//  - the browser guest uses one persistent cookie jar for the whole machine,
//    so a login survives switching Workspace, reopening a tab or restarting
//    (DSH_SHARED_IDENTITY selects which jar: the FNV-1a hash of that string)
// Run with Electron in ELECTRON_RUN_AS_NODE mode so asar fs support is available.
// Override paths with DSH_ASAR_ORIGINAL / DSH_ASAR_WORK when the install lives elsewhere.
const fs = require('node:fs')
const path = require('node:path')

const ORIGINAL = process.env.DSH_ASAR_ORIGINAL || 'D:\\DEEPSEEK HARNESS\\resources\\app.asar'
const WORK = process.env.DSH_ASAR_WORK || path.join(__dirname, '.asar-work')
const PATCHED_ASAR = path.join(WORK, 'app-patched.asar')
const PATCHED_UNPACKED_DIR = PATCHED_ASAR + '.unpacked'
fs.mkdirSync(WORK, { recursive: true })

function fail(message) {
  console.error('FAIL ' + message)
  process.exit(1)
}

// --------------------------------------------------- read reference files (asar fs on)
const asarPkgJson = fs.readFileSync(path.join(ORIGINAL, 'package.json'), 'utf8')
const asarPreload = fs.readFileSync(path.join(ORIGINAL, 'lib', 'preload-app.cjs'))
const original = fs.readFileSync(path.join(ORIGINAL, 'lib', 'main.js'), 'utf8')
fs.writeFileSync(path.join(WORK, 'main.original.js'), original, 'utf8')
console.log('read lib/main.js bytes=' + Buffer.byteLength(original) + ' package.json bytes=' + asarPkgJson.length)

// --------------------------------------------------- patch source
let patched = original

// One cookie jar for every Workspace / every Session. DSH derives the storage
// identity from the Workspace CWD ("cwd:<path>") or, for ungrouped Sessions,
// from the Session id ("session:<id>"); hashing that string keeps the jars
// apart. Here the identity is a fixed string instead, so every built-in browser
// tab shares one persistent partition. Set DSH_SHARED_IDENTITY to the identity
// of an existing jar (e.g. "cwd:C:\path\to\workspace") to keep its logins.
const SHARED_IDENTITY = process.env.DSH_SHARED_IDENTITY || 'dsh-shared'
function fnv1a(text) {
  let hash = 2166136261
  for (const char of text) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}
const sharedHash = fnv1a(SHARED_IDENTITY).toString(16)
const expectedHash = process.env.DSH_EXPECT_HASH
if (expectedHash !== undefined && expectedHash !== sharedHash) {
  fail('shared partition hash ' + sharedHash + ' != expected ' + expectedHash)
}
console.log('shared identity=' + JSON.stringify(SHARED_IDENTITY) + ' -> partition hash=' + sharedHash)
const partitionPattern = 'partition = `dsh-sidebar-browser-${randomUUID()}`'
const partitionReplacement = 'partition = "persist:dsh-sidebar-browser-' + sharedHash + '"'
const partitionHits = patched.split(partitionPattern).length - 1
if (partitionHits !== 1) fail('partition pattern hits=' + partitionHits)
patched = patched.replace(partitionPattern, partitionReplacement)
console.log('patch 1 ok: one shared persistent partition')

const openPattern = /if \(attachedLease !== void 0 && lease\?\.guest === guest[^]*?return \{ action: "deny" \};\s*\}\);/
const openMatches = patched.match(new RegExp(openPattern.source, 'g'))
if (openMatches === null) fail('window-open pattern not found')
if (openMatches.length !== 1) fail('window-open pattern is ambiguous: ' + openMatches.length)
const openReplacement = [
  'if (postBody === void 0 && attachedLease !== void 0 && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed() && this.allowedNavigation(url)) {',
  '\t\t\t\t\treturn { action: "allow" };',
  '\t\t\t\t}',
  '\t\t\t\treturn { action: "deny" };',
  '\t\t\t});',
  '\t\t\tguest.on("did-create-window", (popupWindow) => {',
  '\t\t\t\tconst popup = popupWindow?.webContents;',
  '\t\t\t\tif (popup === void 0) return;',
  '\t\t\t\tpopup.setWindowOpenHandler(() => ({ action: "deny" }));',
  '\t\t\t\tpopup.on("will-frame-navigate", (event) => {',
  '\t\t\t\t\tif (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault();',
  '\t\t\t\t});',
  '\t\t\t\tpopup.on("will-redirect", (event, target, _inPlace, mainFrame) => {',
  '\t\t\t\t\tif (mainFrame && !this.allowedNavigation(target)) event.preventDefault();',
  '\t\t\t\t});',
  '\t\t\t});',
].join('\n')
patched = patched.replace(openPattern, openReplacement)
console.log('patch 2 ok: window.open allowed for permitted URLs')

fs.writeFileSync(path.join(WORK, 'main.patched.js'), patched, 'utf8')
console.log('patched lib/main.js bytes=' + Buffer.byteLength(patched))

// --------------------------------------------------- asar surgery (raw bytes)
process.noAsar = true
const archive = fs.readFileSync(ORIGINAL)

// layout: [u32 4][u32 headerSize][u32 payloadSize][u32 jsonSize][json][padding][data]
const sizeField = archive.readUInt32LE(0)
const headerSize = archive.readUInt32LE(4)
const payloadSize = archive.readUInt32LE(8)
const jsonSize = archive.readUInt32LE(12)
const jsonStart = 16
const base = 8 + Number(headerSize)
if (sizeField !== 4) fail('unexpected size field ' + sizeField)
if (payloadSize !== 4 + jsonSize + ((4 - (jsonSize % 4)) % 4)) fail('payload size mismatch ' + payloadSize)
console.log('asar size=' + archive.length + ' headerSize=' + headerSize + ' payloadSize=' + payloadSize + ' jsonSize=' + jsonSize + ' base=' + base)

const header = JSON.parse(archive.subarray(jsonStart, jsonStart + jsonSize).toString('utf8'))

function entryOf(tree, parts) {
  let node = tree
  for (const part of parts) node = node.files[part]
  return node
}

const mainEntry = entryOf(header, ['lib', 'main.js'])
if (mainEntry === undefined) fail('header has no lib/main.js entry')
console.log('lib/main.js entry size=' + mainEntry.size + ' offset=' + mainEntry.offset + ' unpacked=' + mainEntry.unpacked)

const checks = [
  [['package.json'], Buffer.from(asarPkgJson, 'utf8')],
  [['lib', 'main.js'], Buffer.from(original, 'utf8')],
  [['lib', 'preload-app.cjs'], asarPreload],
]
for (const [parts, expected] of checks) {
  const entry = entryOf(header, parts)
  const entryOffset = Number(entry.offset)
  const entrySize = Number(entry.size)
  const slice = archive.subarray(base + entryOffset, base + entryOffset + entrySize)
  let firstDiff = -1
  for (let i = 0; i < Math.min(slice.length, expected.length); i++) {
    if (slice[i] !== expected[i]) { firstDiff = i; break }
  }
  const same = slice.length === expected.length && firstDiff === -1
  console.log('offset check ' + parts.join('/') + ' -> ' + same + ' (entry offset=' + entryOffset + ' size=' + entrySize + ' slice=' + slice.length + ' expected=' + expected.length + ' firstDiff=' + firstDiff + ')')
  if (!same) {
    console.log('  slice: ' + JSON.stringify(slice.subarray(0, 120).toString('utf8')))
    console.log('  expect: ' + JSON.stringify(expected.subarray(0, 120).toString('utf8')))
    fail('offset math wrong for ' + parts.join('/'))
  }
}

mainEntry.unpacked = true
const newJsonText = JSON.stringify(header)
const newJsonSize = Math.ceil(newJsonText.length / 4) * 4
const paddedJson = newJsonText + ' '.repeat(newJsonSize - newJsonText.length)
const newPayloadSize = 4 + newJsonSize
const newHeaderSize = 4 + newPayloadSize
const newBase = 8 + newHeaderSize
const delta = newHeaderSize - Number(headerSize)
if (delta % 4 !== 0) fail('header delta not aligned: ' + delta)
console.log('header grows by ' + delta + ' bytes (newJsonSize=' + newJsonSize + ' newBase=' + newBase + ')')

const out = Buffer.allocUnsafe(archive.length + delta)
out.writeUInt32LE(4, 0)
out.writeUInt32LE(newHeaderSize, 4)
out.writeUInt32LE(newPayloadSize, 8)
out.writeUInt32LE(newJsonSize, 12)
out.write(paddedJson, jsonStart, 'utf8')
archive.copy(out, newBase, base)
fs.writeFileSync(PATCHED_ASAR, out)
fs.mkdirSync(path.join(PATCHED_UNPACKED_DIR, 'lib'), { recursive: true })
fs.writeFileSync(path.join(PATCHED_UNPACKED_DIR, 'lib', 'main.js'), patched, 'utf8')
process.noAsar = false
console.log('wrote ' + PATCHED_ASAR + ' bytes=' + out.length + ' + unpacked/lib/main.js')

// --------------------------------------------------- verify with Electron's own asar reader
const viaElectron = fs.readFileSync(path.join(PATCHED_ASAR, 'lib', 'main.js'), 'utf8')
console.log('verify: reader returns patched main.js -> ' + (viaElectron === patched))
const viaElectronPkg = fs.readFileSync(path.join(PATCHED_ASAR, 'package.json'), 'utf8')
console.log('verify: packed package.json still readable -> ' + (viaElectronPkg === asarPkgJson))
const viaElectronPreload = fs.readFileSync(path.join(PATCHED_ASAR, 'lib', 'preload-app.cjs'))
console.log('verify: packed preload-app.cjs still readable -> ' + viaElectronPreload.equals(asarPreload))
console.log('verify: readdir lib -> ' + fs.readdirSync(path.join(PATCHED_ASAR, 'lib')).join(','))
console.log('DONE')


