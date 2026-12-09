// V5.2-G3.6.6 T6-B + T6.1: build an immutable release directory from a Git commit.
//
// The release set is defined by probe/release-files.json *in the commit being
// released*, so a release cannot silently pick up worktree-only files. Every
// byte is read with `git show <commit>:probe/<path>`, i.e. from the object
// database, never from the working tree. That makes the build reproducible even
// while the worktree has uncommitted edits or a different branch checked out.
//
// T6.1: the identity file list is also read from the commit being built (its
// probe/build-identity.js TRACKED_FILES). Importing TRACKED_FILES from the
// current worktree was wrong: a historical commit could be sealed with a list
// from a different branch. The commit is now the only source of truth, and the
// release list, the identity list and the files actually written must agree.
//
// T6.1: every entry must be a normalised relative POSIX path. Names are checked
// before anything is created or written, so a rejected list cannot leave
// partial output or touch a file outside the release directory.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { releaseDigest, releasePathProblem } from '../v6-release.js'

export const RELEASE_LIST_PATH = 'probe/release-files.json'
export const TRACKED_LIST_PATH = 'probe/build-identity.js'

export class ReleaseBuildError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'ReleaseBuildError'
    this.code = code
    Object.assign(this, extra)
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Read one file from a commit; injectable for tests. */
export function gitShowFile({ repo, commit, path, run }) {
  const out = run(['git', '-C', repo, 'show', `${commit}:${path}`])
  if (out.code !== 0) throw new Error(`git show ${commit}:${path} failed: ${out.stderr}`)
  return out.stdout
}

const IDENT_START = /[A-Za-z_$]/
const IDENT_PART = /[\w$]/
const DECLARATOR_IDENTS = new Set(['const', 'let', 'var'])
const CONTINUATION_IDENTS = new Set(['instanceof', 'in', 'of'])
// After these tokens a `/` starts a regular expression, not a division.
const REGEX_START_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_START_IDENT = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await'])

function tokenize(source) {
  const text = String(source)
  const tokens = []
  let i = 0
  const fail = (message) => {
    throw new ReleaseBuildError('TRACKED_SOURCE_INVALID', message)
  }
  while (i < text.length) {
    const ch = text[i]
    const start = i
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) fail('unterminated block comment')
      i = end + 2
      continue
    }
    if (ch === '/') {
      const prev = tokens[tokens.length - 1]
      const regexStart = !prev
        || (prev.type === 'punct' && REGEX_START_PUNCT.has(prev.value))
        || (prev.type === 'ident' && REGEX_START_IDENT.has(prev.value))
      if (!regexStart) {
        tokens.push({ type: 'punct', value: '/', pos: start })
        i += 1
        continue
      }
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < text.length) {
        const c = text[j]
        if (c === '\n') break
        if (c === '\\') {
          j += 2
          continue
        }
        if (inClass) {
          if (c === ']') inClass = false
          j += 1
          continue
        }
        if (c === '[') {
          inClass = true
          j += 1
          continue
        }
        if (c === '/') {
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (!closed) fail('unterminated regular expression literal')
      while (j < text.length && /[a-z]/i.test(text[j])) j += 1
      tokens.push({ type: 'regex', pos: start })
      i = j
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      let value = ''
      let closed = false
      while (j < text.length) {
        const c = text[j]
        if (c === '\\') {
          if (j + 1 >= text.length) break
          value += text[j + 1]
          j += 2
          continue
        }
        if (c === ch) {
          closed = true
          j += 1
          break
        }
        if (c === '\n') break
        value += c
        j += 1
      }
      if (!closed) fail('unterminated string literal')
      tokens.push({ type: 'string', value, pos: start })
      i = j
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let closed = false
      while (j < text.length) {
        const c = text[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '`') {
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (!closed) fail('unterminated template literal')
      tokens.push({ type: 'template', pos: start })
      i = j
      continue
    }
    if (IDENT_START.test(ch)) {
      let j = i + 1
      while (j < text.length && IDENT_PART.test(text[j])) j += 1
      tokens.push({ type: 'ident', value: text.slice(i, j), pos: start })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < text.length && /[0-9a-fA-FxX._]/.test(text[j])) j += 1
      tokens.push({ type: 'number', value: text.slice(i, j), pos: start })
      i = j
      continue
    }
    tokens.push({ type: 'punct', value: ch, pos: start })
    i += 1
  }
  return tokens
}

function isPunct(token, value) {
  return token?.type === 'punct' && token.value === value
}

function isIdent(token, value) {
  return token?.type === 'ident' && token.value === value
}

function describeToken(token) {
  if (!token) return 'end of file'
  return token.type === 'punct' || token.type === 'ident' ? `${token.type} ${JSON.stringify(token.value)}` : token.type
}

/**
 * True when the module re-exports the binding via `export { TRACKED_FILES }`.
 * That form is not supported, but it must be rejected explicitly instead of
 * being reported as "no declaration at all".
 */
function hasIndirectExport(tokens, depths) {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (!isIdent(tokens[i], 'export') || !isPunct(tokens[i + 1], '{') || depths[i] !== 0) continue
    for (let j = i + 2; j < tokens.length; j += 1) {
      if (isPunct(tokens[j], '}')) break
      if (isIdent(tokens[j], 'TRACKED_FILES')) return true
    }
  }
  return false
}

/**
 * Parse TRACKED_FILES out of the build-identity.js source of a commit.
 *
 * T6.1.1: this is a strict reader, not a regex extractor. The declaration must
 * be a single static array of string literals (optionally wrapped in
 * Object.freeze(...)); any other element -- numbers, calls, spreads, template
 * literals -- rejects the whole declaration instead of being skipped. A file
 * with zero or several declarations is rejected too, so a malformed list can
 * never yield a partially populated identity manifest.
 *
 * T6.1.2: the right-hand side must be the whole expression; trailing member
 * access, calls, operators or index access reject the declaration.
 *
 * T6.1.3: only a module-top-level `export const|let|var TRACKED_FILES = ...`
 * counts. A nested local of the same name and an indirect `export { ... }`
 * form are rejected, so the identity list can never come from a binding the
 * module does not actually export.
 */
export function parseTrackedFiles(source) {
  const tokens = tokenize(source)
  const text = String(source)
  // T6.1.3/T6.1.4: brace depth per token, so a declaration nested in a function,
  // block, class body or conditional is not mistaken for the module's binding.
  // T6.1.4: an unbalanced `}` or an unclosed `{` is a structure error, not
  // something to silently clamp -- otherwise extra braces could shift the
  // depth of the declaration and make a nested binding look top-level.
  const depths = []
  let depth = 0
  for (const token of tokens) {
    if (isPunct(token, '}')) {
      if (depth === 0) {
        throw new ReleaseBuildError('TRACKED_SOURCE_INVALID', 'build-identity.js has an unmatched "}"')
      }
      depth -= 1
    }
    depths.push(depth)
    if (isPunct(token, '{')) depth += 1
  }
  if (depth !== 0) {
    throw new ReleaseBuildError('TRACKED_SOURCE_INVALID', 'build-identity.js has an unclosed "{"')
  }
  // Count every binding of the name, at any depth. More than one is rejected
  // even when exactly one of them is the exported module-level binding, so a
  // later local shadow can never coexist with the identity list.
  const bindings = []
  for (let k = 1; k < tokens.length - 1; k += 1) {
    if (
      isIdent(tokens[k], 'TRACKED_FILES')
      && isPunct(tokens[k + 1], '=')
      && tokens[k - 1].type === 'ident'
      && DECLARATOR_IDENTS.has(tokens[k - 1].value)
    ) {
      bindings.push({
        valueAt: k + 2,
        exported: isIdent(tokens[k - 2], 'export') && depths[k - 2] === 0,
      })
    }
  }
  if (bindings.length > 1) {
    throw new ReleaseBuildError('TRACKED_DECL_MULTIPLE', 'build-identity.js declares TRACKED_FILES more than once')
  }
  const exported = bindings.filter((binding) => binding.exported)
  if (exported.length === 0) {
    if (hasIndirectExport(tokens, depths)) {
      throw new ReleaseBuildError(
        'TRACKED_EXPORT_UNSUPPORTED',
        'TRACKED_FILES is only exported indirectly (`export { ... }`); the parser accepts only `export const|let|var TRACKED_FILES = ...`',
      )
    }
    throw new ReleaseBuildError('TRACKED_DECL_MISSING', 'build-identity.js has no top-level exported TRACKED_FILES declaration')
  }

  let p = exported[0].valueAt
  let frozen = false
  if (isIdent(tokens[p], 'Object') && isPunct(tokens[p + 1], '.') && isIdent(tokens[p + 2], 'freeze') && isPunct(tokens[p + 3], '(')) {
    frozen = true
    p += 4
  }
  if (!isPunct(tokens[p], '[')) {
    throw new ReleaseBuildError('TRACKED_DECL_UNSUPPORTED', `TRACKED_FILES must be an array literal, got ${describeToken(tokens[p])}`)
  }
  p += 1

  const names = []
  let expectingValue = true
  let closed = false
  while (p < tokens.length) {
    const token = tokens[p]
    if (isPunct(token, ']')) {
      closed = true
      p += 1
      break
    }
    if (expectingValue) {
      if (token.type !== 'string') {
        throw new ReleaseBuildError(
          'TRACKED_ELEMENT_INVALID',
          `TRACKED_FILES accepts only string literals, got ${describeToken(token)}`,
        )
      }
      names.push(token.value)
      expectingValue = false
      p += 1
      continue
    }
    if (isPunct(token, ',')) {
      expectingValue = true
      p += 1
      continue
    }
    throw new ReleaseBuildError(
      'TRACKED_ELEMENT_INVALID',
      `TRACKED_FILES accepts only comma-separated string literals, got ${describeToken(token)}`,
    )
  }
  if (!closed) throw new ReleaseBuildError('TRACKED_DECL_UNCLOSED', 'TRACKED_FILES array is not closed')
  if (frozen) {
    if (!isPunct(tokens[p], ')')) throw new ReleaseBuildError('TRACKED_DECL_UNCLOSED', 'Object.freeze( is not closed')
    p += 1
  }

  // T6.1.2: the value must be the whole right-hand side. Only a statement
  // terminator, end of file, or an automatic-semicolon boundary may follow;
  // anything that could extend the expression (member access, call, operator,
  // index) means the exported value is not the array we parsed.
  const trailing = tokens[p]
  if (trailing) {
    const closesAt = tokens[p - 1].pos + 1
    const newlineAfterValue = text.slice(closesAt, trailing.pos).includes('\n')
    const continues = trailing.type !== 'ident' || CONTINUATION_IDENTS.has(trailing.value)
    if (!isPunct(trailing, ';') && !(newlineAfterValue && !continues)) {
      throw new ReleaseBuildError(
        'TRACKED_TRAILING_EXPRESSION',
        `unexpected token after TRACKED_FILES value: ${describeToken(trailing)}`,
      )
    }
  }
  if (names.length === 0) throw new ReleaseBuildError('TRACKED_LIST_EMPTY', 'TRACKED_FILES is empty')

  const seen = new Set()
  for (const name of names) {
    const problem = releasePathProblem(name)
    if (problem) throw new ReleaseBuildError('TRACKED_PATH_UNSAFE', `TRACKED_FILES entry is unsafe (${problem}): ${name}`, { path: name })
    if (seen.has(name)) throw new ReleaseBuildError('TRACKED_LIST_INVALID', `duplicate TRACKED_FILES entry: ${name}`)
    seen.add(name)
  }
  return names
}

/** The identity file list of a commit, never of the current worktree. */
export function trackedFilesAtCommit({ repo, commit, run }) {
  let raw
  try {
    raw = gitShowFile({ repo, commit, path: TRACKED_LIST_PATH, run })
  } catch (error) {
    throw new ReleaseBuildError('TRACKED_LIST_MISSING', `cannot read ${TRACKED_LIST_PATH} at ${commit}: ${error.message}`)
  }
  return parseTrackedFiles(raw)
}

/**
 * Materialise a release directory.
 *
 * `run(args)` returns { code, stdout(Buffer), stderr(string) }; `writeFile(bytes)`
 * and `mkdir()` are injectable so the file-set logic is testable without git.
 */
export function buildRelease({
  repo,
  commit,
  outDir,
  run,
  writeFile = (path, bytes) => writeFileSync(path, bytes),
  mkdir = (path) => mkdirSync(path, { recursive: true }),
  readOnly = false,
  generatedAt = null,
} = {}) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(commit)) {
    throw new ReleaseBuildError('COMMIT_INVALID', 'buildRelease: commit must be a hex SHA')
  }
  let list
  try {
    list = JSON.parse(String(gitShowFile({ repo, commit, path: RELEASE_LIST_PATH, run })))
  } catch (error) {
    if (error instanceof ReleaseBuildError) throw error
    throw new ReleaseBuildError('RELEASE_LIST_MISSING', `cannot read ${RELEASE_LIST_PATH} at ${commit}: ${error.message}`)
  }
  if (!Array.isArray(list.files) || list.files.length === 0) {
    throw new ReleaseBuildError('RELEASE_LIST_INVALID', 'release-files.json has no files')
  }
  const unique = [...new Set(list.files)]
  if (unique.length !== list.files.length) {
    throw new ReleaseBuildError('RELEASE_LIST_DUPLICATE', 'duplicate entries in release-files.json')
  }

  // Both lists come from the commit, and both are validated before anything is
  // created or written: a rejected list must leave no partial output and must
  // not touch a file outside outDir. The identity list is read first so an
  // unsafe tracked name is reported as such even when the release list repeats it.
  const tracked = trackedFilesAtCommit({ repo, commit, run })

  for (const name of unique) {
    const problem = releasePathProblem(name)
    if (problem) {
      throw new ReleaseBuildError('RELEASE_PATH_UNSAFE', `unsafe release path (${problem}): ${name}`, { path: name })
    }
  }

  const missingTracked = tracked.filter((name) => !unique.includes(name))
  if (missingTracked.length) {
    throw new ReleaseBuildError(
      'TRACKED_MISSING_FROM_RELEASE',
      `release list misses identity-tracked files: ${missingTracked.join(', ')}`,
      { missing: missingTracked },
    )
  }

  mkdir(outDir)
  const files = {}
  const written = []
  for (const name of unique) {
    const bytes = gitShowFile({ repo, commit, path: `probe/${name}`, run })
    const dest = join(outDir, ...name.split('/'))
    mkdir(dirname(dest))
    writeFile(dest, bytes)
    written.push(dest)
    files[name] = { size: bytes.length, sha256: sha256(bytes) }
  }

  if (generatedAt === null) {
    const out = run(['git', '-C', repo, 'show', '-s', '--format=%cI', commit])
    if (out.code === 0) generatedAt = String(out.stdout).trim()
  }
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new ReleaseBuildError('GENERATED_AT_INVALID', 'buildRelease: cannot determine generatedAt')
  }
  const identity = {
    schema: 1,
    sourceCommit: commit,
    generatedAt,
    files: Object.fromEntries(tracked.map((name) => [name, files[name].sha256])),
  }
  const identityBytes = Buffer.from(JSON.stringify(identity, null, 2) + '\n')
  writeFile(join(outDir, 'build-identity.json'), identityBytes)
  written.push(join(outDir, 'build-identity.json'))
  files['build-identity.json'] = { size: identityBytes.length, sha256: sha256(identityBytes) }

  const manifest = {
    schema: 1,
    sourceCommit: commit,
    generatedAt,
    digest: releaseDigest(files),
    files,
  }
  writeFile(join(outDir, 'release-manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
  if (readOnly) {
    for (const path of written) chmodSync(path, 0o444)
    chmodSync(join(outDir, 'release-manifest.json'), 0o444)
  }
  return { manifest, files: written.length }
}

/** Resolve the full SHA for a ref so the manifest records a commit, not a name. */
export function resolveCommit({ repo, ref, run }) {
  const out = run(['git', '-C', repo, 'rev-parse', ref])
  if (out.code !== 0) throw new Error(`git rev-parse ${ref} failed: ${out.stderr}`)
  return String(out.stdout).trim()
}
