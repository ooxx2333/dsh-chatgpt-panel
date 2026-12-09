# V5.2-G3.6.4.2 源码位置索引（精确到行）

- 基线：`e690f6924f1c439bcfd738cc19d15d093d9b1959`
- 目标 HEAD：`b5f7d736b1638fa4153ca133900d4321e9f84b58`
- 下列行号为 **目标 HEAD 文件内容**中的行号；每段代码为该函数的完整源码。
- 完整文件见 `files/` 目录；其余上下文（`import`、常量、其他函数）见同文件。

## 1. 恢复根目录：lstat、分类与创建后复核

文件：`probe/tools/g364-backup.js`

- `classifyTargetRoot()` 是唯一判定根路径类型的入口，用 `lstatSync` 而不是 `statSync`，因此 Junction/符号链接不会被跟随；返回五种状态。
- `restoreBackup()` 先对根路径分类：`link` → `TARGET_ROOT_SYMLINK`；`other` → `TARGET_ROOT_NOT_DIRECTORY`；`unknown` → `TARGET_ROOT_UNVERIFIABLE`（fail closed）；`missing` 时 `mkdirSync` 之后**再次**调用 `classifyTargetRoot()` 复核，复核不是 `directory` 就拒绝；只有 `directory` 且为空才继续。
- 复核之后才做路径规划（`isInside` + `checkTargetAncestors`），因此根目录的链接逃逸发生在任何文件写入之前。

### `classifyTargetRoot` — probe/tools/g364-backup.js:208-218

```js
function classifyTargetRoot(root) {
  try {
    const st = lstatSync(root)
    if (st.isSymbolicLink()) return 'link'
    if (st.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    return 'unknown'
  }
}
```

### `restoreBackup` — probe/tools/g364-backup.js:227-346

```js
export function restoreBackup({ backupDir, toDir, manifest }) {
  let expected = manifest
  if (!expected) {
    try {
      expected = JSON.parse(readFileSync(join(backupDir, BACKUP_MANIFEST), 'utf8'))
    } catch {
      return { ok: false, restored: 0, problems: [{ code: 'BACKUP_MANIFEST_UNREADABLE' }], verification: null }
    }
  }
  const validation = validateBackupManifest(expected)
  if (!validation.ok) {
    return { ok: false, restored: 0, problems: validation.problems, verification: null }
  }

  const root = resolve(toDir)
  const rootKind = classifyTargetRoot(root)
  if (rootKind === 'link') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_SYMLINK', path: root }], verification: null }
  }
  if (rootKind === 'other') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_NOT_DIRECTORY', path: root }], verification: null }
  }
  if (rootKind === 'unknown') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
  }
  if (rootKind === 'missing') {
    mkdirSync(root, { recursive: true })
    if (classifyTargetRoot(root) !== 'directory') {
      return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
    }
  } else if (readdirSync(root).length > 0) {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_NOT_EMPTY' }], verification: null }
  }

  // Plan every write before touching the disk: path boundary + target ancestors.
  const problems = []
  const plans = []
  for (const entry of expected.files) {
    const target = resolve(root, entry.path)
    if (!isInside(root, target)) {
      problems.push({ code: 'TARGET_OUTSIDE_ROOT', path: entry.path })
      continue
    }
    const ancestor = checkTargetAncestors(root, entry.path)
    if (ancestor) {
      problems.push(ancestor)
      continue
    }
    plans.push({ entry, target })
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  // Read and verify EVERY backup file before the first write.
  const buffers = new Map()
  for (const { entry } of plans) {
    const source = join(backupDir, entry.path)
    let st
    try {
      st = lstatSync(source)
    } catch {
      problems.push({ code: 'BACKUP_FILE_MISSING', path: entry.path })
      continue
    }
    if (st.isSymbolicLink()) {
      problems.push({ code: 'BACKUP_SYMLINK', path: entry.path })
      continue
    }
    if (!st.isFile()) {
      problems.push({ code: 'BACKUP_UNSUPPORTED_TYPE', path: entry.path })
      continue
    }
    const bytes = readFileSync(source)
    if (bytes.length !== entry.bytes) {
      problems.push({ code: 'BACKUP_SIZE_MISMATCH', path: entry.path })
      continue
    }
    if (sha256(bytes) !== entry.sha256) {
      problems.push({ code: 'BACKUP_FILE_CORRUPT', path: entry.path })
      continue
    }
    buffers.set(entry.path, bytes)
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  for (const { entry, target } of plans) {
    const bytes = buffers.get(entry.path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, bytes)
    const written = lstatSync(target)
    if (!written.isFile() || sha256(readFileSync(target)) !== entry.sha256) {
      return { ok: false, restored: 0, problems: [{ code: 'RESTORE_HASH_MISMATCH', path: entry.path }], verification: null }
    }
  }

  const actual = scanTarget(root)
  const verification = { fileCount: actual.length, totalBytes: 0, digest: digestEntries(actual), reasons: [] }
  const byPath = new Map(expected.files.map((f) => [f.path, f]))
  for (const found of actual) {
    const entry = byPath.get(found.path)
    if (!entry) {
      verification.reasons.push({ code: 'TARGET_FILE_EXTRA', path: found.path })
      continue
    }
    if (found.symlink) verification.reasons.push({ code: 'TARGET_SYMLINK', path: found.path })
    else if (found.unsupported) verification.reasons.push({ code: 'TARGET_UNSUPPORTED_TYPE', path: found.path })
    else {
      verification.totalBytes += found.bytes
      if (found.sha256 !== entry.sha256) verification.reasons.push({ code: 'TARGET_FILE_MODIFIED', path: found.path })
    }
  }
  for (const entry of expected.files) if (!actual.some((a) => a.path === entry.path)) {
    verification.reasons.push({ code: 'TARGET_FILE_MISSING', path: entry.path })
  }
  if (verification.fileCount !== expected.fileCount) verification.reasons.push({ code: 'TARGET_COUNT_MISMATCH' })
  if (verification.totalBytes !== expected.totalBytes) verification.reasons.push({ code: 'TARGET_TOTAL_BYTES_MISMATCH' })
  if (verification.digest !== expected.digest) verification.reasons.push({ code: 'TARGET_DIGEST_MISMATCH' })

  const ok = verification.reasons.length === 0
  return { ok, restored: ok ? plans.length : 0, problems: ok ? [] : verification.reasons, verification }
}
```

## 2. 备份文件：从类型检查、读取、哈希校验到写入

文件：`probe/tools/g364-backup.js`

- 阶段一（规划）：`validateBackupManifest()` 校验清单自身（schema、路径、重复、字节、SHA256 格式、聚合 digest）；每条路径经 `isInside()` 做 `resolve/relative` 边界校验，并经 `checkTargetAncestors()` 用 `lstat` 拒绝目标内已有的链接/非目录祖先。
- 阶段二（pre-flight）：对每个计划项 `lstat` 备份源 → 拒绝链接（`BACKUP_SYMLINK`）与非普通文件（`BACKUP_UNSUPPORTED_TYPE`）→ `readFileSync` 读入内存 → 字节数不符 `BACKUP_SIZE_MISMATCH` → SHA256 不符 `BACKUP_FILE_CORRUPT`。所有文件都进入 `buffers` 后，只要有任何一条 problem 就整体返回、**不写一个字节**。
- 阶段三（写入）：只从 `buffers` 取字节写盘，写后立即 `lstat` + 重新读回计算 SHA256（不等则 `RESTORE_HASH_MISMATCH`）。
- 阶段四（恢复后扫描）：`scanTarget()` 用 lstat 重扫整个目标，比对文件数、总字节、逐文件哈希与聚合 digest，额外/缺失/修改分别报 `TARGET_FILE_EXTRA`/`TARGET_FILE_MISSING`/`TARGET_FILE_MODIFIED`。
- 如实说明：阶段三没有事务或整树 rename，写入本身不是原子的；保证的是“全部校验完成后才开始写”。

### `checkRelativePath` — probe/tools/g364-backup.js:37-59

```js
export function checkRelativePath(path, seen = new Set()) {
  const problems = []
  const add = (code, detail) => problems.push({ code, path: String(path), detail })
  if (typeof path !== 'string') {
    add('PATH_NOT_STRING')
    return problems
  }
  if (path.length === 0) {
    add('EMPTY_PATH')
    return problems
  }
  if (path.includes('\0')) add('PATH_NUL')
  if (path.includes('\\')) add('PATH_BACKSLASH')
  if (/^[A-Za-z]:/.test(path)) add('PATH_DRIVE')
  if (path.startsWith('//')) add('PATH_UNC')
  if (path.startsWith('/')) add('PATH_ABSOLUTE')
  const segments = path.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) add('PATH_TRAVERSAL')
  if (segments.some((s) => RESERVED.test(s))) add('PATH_RESERVED')
  if (segments.some((s) => /[ .]$/.test(s))) add('PATH_AMBIGUOUS')
  if (seen.has(path)) add('PATH_DUPLICATE')
  return problems
}
```

### `validateBackupManifest` — probe/tools/g364-backup.js:61-97

```js
export function validateBackupManifest(manifest) {
  const problems = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, problems: [{ code: 'MANIFEST_INVALID' }] }
  }
  if (manifest.schema !== BACKUP_SCHEMA) problems.push({ code: 'MANIFEST_SCHEMA' })
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    problems.push({ code: 'MANIFEST_FILES' })
    return { ok: false, problems }
  }
  if (!Number.isInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) {
    problems.push({ code: 'FILE_COUNT_MISMATCH' })
  }
  if (!Number.isInteger(manifest.totalBytes) || manifest.totalBytes < 0) problems.push({ code: 'TOTAL_BYTES_INVALID' })
  if (typeof manifest.digest !== 'string' || !SHA256_RE.test(manifest.digest)) problems.push({ code: 'DIGEST_FORMAT' })
  const seen = new Set()
  let sum = 0
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') {
      problems.push({ code: 'ENTRY_INVALID' })
      continue
    }
    problems.push(...checkRelativePath(entry.path, seen))
    if (typeof entry.path === 'string') seen.add(entry.path)
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) problems.push({ code: 'BYTES_INVALID', path: entry.path })
    else sum += entry.bytes
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      problems.push({ code: 'SHA_FORMAT', path: entry.path })
    }
  }
  if (Number.isInteger(manifest.totalBytes) && manifest.totalBytes !== sum) problems.push({ code: 'TOTAL_BYTES_MISMATCH' })
  // The manifest must be internally consistent before it is trusted.
  if (problems.length === 0 && manifest.digest !== digestEntries(manifest.files)) {
    problems.push({ code: 'DIGEST_MISMATCH' })
  }
  return { ok: problems.length === 0, problems }
}
```

### `isInside` — probe/tools/g364-backup.js:99-102

```js
function isInside(root, target) {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}
```

### `checkTargetAncestors` — probe/tools/g364-backup.js:105-120

```js
function checkTargetAncestors(root, filePath) {
  const segments = filePath.split('/')
  let current = root
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i])
    let st
    try {
      st = lstatSync(current)
    } catch {
      return null
    }
    if (st.isSymbolicLink()) return { code: 'TARGET_SYMLINK', path: filePath }
    if (!st.isDirectory()) return { code: 'TARGET_NOT_A_DIRECTORY', path: filePath }
  }
  return null
}
```

### `restoreBackup` — probe/tools/g364-backup.js:227-346

```js
export function restoreBackup({ backupDir, toDir, manifest }) {
  let expected = manifest
  if (!expected) {
    try {
      expected = JSON.parse(readFileSync(join(backupDir, BACKUP_MANIFEST), 'utf8'))
    } catch {
      return { ok: false, restored: 0, problems: [{ code: 'BACKUP_MANIFEST_UNREADABLE' }], verification: null }
    }
  }
  const validation = validateBackupManifest(expected)
  if (!validation.ok) {
    return { ok: false, restored: 0, problems: validation.problems, verification: null }
  }

  const root = resolve(toDir)
  const rootKind = classifyTargetRoot(root)
  if (rootKind === 'link') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_SYMLINK', path: root }], verification: null }
  }
  if (rootKind === 'other') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_NOT_DIRECTORY', path: root }], verification: null }
  }
  if (rootKind === 'unknown') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
  }
  if (rootKind === 'missing') {
    mkdirSync(root, { recursive: true })
    if (classifyTargetRoot(root) !== 'directory') {
      return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
    }
  } else if (readdirSync(root).length > 0) {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_NOT_EMPTY' }], verification: null }
  }

  // Plan every write before touching the disk: path boundary + target ancestors.
  const problems = []
  const plans = []
  for (const entry of expected.files) {
    const target = resolve(root, entry.path)
    if (!isInside(root, target)) {
      problems.push({ code: 'TARGET_OUTSIDE_ROOT', path: entry.path })
      continue
    }
    const ancestor = checkTargetAncestors(root, entry.path)
    if (ancestor) {
      problems.push(ancestor)
      continue
    }
    plans.push({ entry, target })
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  // Read and verify EVERY backup file before the first write.
  const buffers = new Map()
  for (const { entry } of plans) {
    const source = join(backupDir, entry.path)
    let st
    try {
      st = lstatSync(source)
    } catch {
      problems.push({ code: 'BACKUP_FILE_MISSING', path: entry.path })
      continue
    }
    if (st.isSymbolicLink()) {
      problems.push({ code: 'BACKUP_SYMLINK', path: entry.path })
      continue
    }
    if (!st.isFile()) {
      problems.push({ code: 'BACKUP_UNSUPPORTED_TYPE', path: entry.path })
      continue
    }
    const bytes = readFileSync(source)
    if (bytes.length !== entry.bytes) {
      problems.push({ code: 'BACKUP_SIZE_MISMATCH', path: entry.path })
      continue
    }
    if (sha256(bytes) !== entry.sha256) {
      problems.push({ code: 'BACKUP_FILE_CORRUPT', path: entry.path })
      continue
    }
    buffers.set(entry.path, bytes)
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  for (const { entry, target } of plans) {
    const bytes = buffers.get(entry.path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, bytes)
    const written = lstatSync(target)
    if (!written.isFile() || sha256(readFileSync(target)) !== entry.sha256) {
      return { ok: false, restored: 0, problems: [{ code: 'RESTORE_HASH_MISMATCH', path: entry.path }], verification: null }
    }
  }

  const actual = scanTarget(root)
  const verification = { fileCount: actual.length, totalBytes: 0, digest: digestEntries(actual), reasons: [] }
  const byPath = new Map(expected.files.map((f) => [f.path, f]))
  for (const found of actual) {
    const entry = byPath.get(found.path)
    if (!entry) {
      verification.reasons.push({ code: 'TARGET_FILE_EXTRA', path: found.path })
      continue
    }
    if (found.symlink) verification.reasons.push({ code: 'TARGET_SYMLINK', path: found.path })
    else if (found.unsupported) verification.reasons.push({ code: 'TARGET_UNSUPPORTED_TYPE', path: found.path })
    else {
      verification.totalBytes += found.bytes
      if (found.sha256 !== entry.sha256) verification.reasons.push({ code: 'TARGET_FILE_MODIFIED', path: found.path })
    }
  }
  for (const entry of expected.files) if (!actual.some((a) => a.path === entry.path)) {
    verification.reasons.push({ code: 'TARGET_FILE_MISSING', path: entry.path })
  }
  if (verification.fileCount !== expected.fileCount) verification.reasons.push({ code: 'TARGET_COUNT_MISMATCH' })
  if (verification.totalBytes !== expected.totalBytes) verification.reasons.push({ code: 'TARGET_TOTAL_BYTES_MISMATCH' })
  if (verification.digest !== expected.digest) verification.reasons.push({ code: 'TARGET_DIGEST_MISMATCH' })

  const ok = verification.reasons.length === 0
  return { ok, restored: ok ? plans.length : 0, problems: ok ? [] : verification.reasons, verification }
}
```

## 3. identity 两侧路径校验

文件：`probe/tools/g364-identity.js`

- `validateReleaseManifest()` 对 manifest.files 的每条 path 调用 `checkRelativePath(path, seen)`，重复路径与非法路径同时检出；清单非法时 `evaluateHostIdentity()` 直接返回具体问题码。
- `evaluateHostIdentity()` 对 identity.files 的每条 path **再次**调用 `checkRelativePath(file.path, seen)`（seen 是 identity 自己的集合）。因此“manifest 与 identity 同时包含同一个恶意路径”不会因为两边一致而通过：manifest 侧已失败，identity 侧也会独立失败。
- 两侧都通过后才做一一对应（缺失 `FILE_MISSING`、多余 `FILE_EXTRA`、字节 `BYTES_MISMATCH`、哈希 `FILE_HASH_MISMATCH`）和聚合 digest 比较。

### `validateReleaseManifest` — probe/tools/g364-identity.js:39-68

```js
export function validateReleaseManifest(manifest) {
  const problems = []
  const bad = (code, path) => problems.push({ code, ...(path ? { path } : {}) })
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, problems: [{ code: CODES.MANIFEST_INVALID }] }
  if (manifest.schema !== SCHEMA) bad(CODES.MANIFEST_INVALID)
  if (typeof manifest.sourceCommit !== 'string' || !SHA40.test(manifest.sourceCommit)) bad(CODES.SOURCE_COMMIT_FORMAT)
  if (typeof manifest.digest !== 'string' || !SHA64.test(manifest.digest)) bad(CODES.MANIFEST_INVALID)
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    bad(CODES.MANIFEST_INVALID)
    return { ok: false, problems }
  }
  const seen = new Set()
  let sum = 0
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') {
      bad(CODES.MANIFEST_INVALID)
      continue
    }
    if (typeof entry.path !== 'string' || entry.path.length === 0) bad(CODES.MANIFEST_INVALID, entry.path)
    for (const problem of checkRelativePath(entry.path, seen)) problems.push(problem)
    if (typeof entry.path === 'string') seen.add(entry.path)
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) bad(CODES.MANIFEST_INVALID, entry.path)
    else sum += entry.bytes
    if (typeof entry.sha256 !== 'string' || !SHA64.test(entry.sha256)) bad(CODES.FILE_HASH_MISMATCH, entry.path)
  }
  if (!Number.isInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) bad(CODES.FILE_COUNT_MISMATCH)
  if (!Number.isInteger(manifest.totalBytes) || manifest.totalBytes !== sum) bad(CODES.MANIFEST_INVALID)
  if (problems.length === 0 && manifest.digest !== digestEntries(manifest.files)) bad(CODES.DIGEST_MISMATCH)
  return { ok: problems.length === 0, problems }
}
```

### `evaluateHostIdentity` — probe/tools/g364-identity.js:70-138

```js
export function evaluateHostIdentity({ status, manifest } = {}) {
  const reasons = []
  const manifestCheck = validateReleaseManifest(manifest)
  if (!manifestCheck.ok) {
    return { ok: false, reasons: manifestCheck.problems, summary: 'release manifest invalid' }
  }
  if (!status || status.hostLoaded !== true) reasons.push({ code: CODES.HOST_NOT_LOADED })
  const identity = status ? status.identity : null
  if (!identity || typeof identity !== 'object') {
    reasons.push({ code: CODES.IDENTITY_MISSING })
    return { ok: false, reasons, summary: 'hostLoaded without identity cannot prove which code is loaded' }
  }
  if (identity.valid !== true) reasons.push({ code: CODES.IDENTITY_INVALID })
  if (!identity.verification || identity.verification.consistent !== true) reasons.push({ code: CODES.IDENTITY_INCONSISTENT })
  if (typeof identity.sourceCommit !== 'string' || !SHA40.test(identity.sourceCommit)) {
    reasons.push({ code: CODES.SOURCE_COMMIT_FORMAT })
  } else if (identity.sourceCommit !== manifest.sourceCommit) {
    reasons.push({ code: CODES.SOURCE_COMMIT_MISMATCH })
  }

  if (!Array.isArray(identity.files)) {
    reasons.push({ code: CODES.IDENTITY_INVALID })
    return { ok: false, reasons, summary: 'identity carries no file list' }
  }
  const seen = new Set()
  for (const file of identity.files) {
    if (!file || typeof file.path !== 'string') {
      reasons.push({ code: CODES.IDENTITY_INVALID })
      continue
    }
    // The identity's own paths are untrusted input too: a malicious path must
    // fail even when the manifest happens to contain the very same path.
    for (const problem of checkRelativePath(file.path, seen)) reasons.push(problem)
    seen.add(file.path)
    if (typeof file.sha256 !== 'string' || !SHA64.test(file.sha256)) {
      reasons.push({ code: CODES.FILE_HASH_MISMATCH, path: file.path })
    }
  }
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f]))
  const identityByPath = new Map(identity.files.map((f) => [f.path, f]))
  for (const entry of manifest.files) {
    const found = identityByPath.get(entry.path)
    if (!found) {
      reasons.push({ code: CODES.FILE_MISSING, path: entry.path })
      continue
    }
    if (found.sha256 !== entry.sha256) reasons.push({ code: CODES.FILE_HASH_MISMATCH, path: entry.path })
    const bytes = Number.isInteger(found.bytes) ? found.bytes : found.size
    if (bytes !== entry.bytes) reasons.push({ code: CODES.BYTES_MISMATCH, path: entry.path })
  }
  for (const file of identity.files) {
    if (!manifestByPath.has(file.path)) reasons.push({ code: CODES.FILE_EXTRA, path: file.path })
  }
  if (identity.files.length !== manifest.fileCount) reasons.push({ code: CODES.FILE_COUNT_MISMATCH })

  const identityEntries = identity.files
    .filter((f) => Number.isInteger(f.bytes ?? f.size) && typeof f.sha256 === 'string')
    .map((f) => ({ path: f.path, bytes: f.bytes ?? f.size, sha256: f.sha256 }))
  const digest = identityEntries.length === identity.files.length ? digestEntries(identityEntries) : null
  if (digest === null) reasons.push({ code: CODES.IDENTITY_INVALID })
  else if (identity.digest !== undefined && identity.digest !== digest) reasons.push({ code: CODES.DIGEST_MISMATCH })
  else if (digest !== manifest.digest) reasons.push({ code: CODES.DIGEST_MISMATCH })

  return {
    ok: reasons.length === 0,
    reasons,
    summary: reasons.length === 0 ? 'loaded identity matches the release manifest' : 'loaded identity does not match',
  }
}
```

## 4. release：manifest、目录扫描、文件读取与哈希

文件：`probe/tools/g364-release.js`

- `scanRelease()` 全程 `lstatSync`：链接只记录路径、不读内容，非普通文件记入 `unsupported`，两者都不会出现在 `files` 里，因此不计入 fileCount/totalBytes/digest。
- `verifyRelease()` 先对 `release-manifest.json` 本身 `lstat`：链接 → `MANIFEST_SYMLINK`，非文件 → `MANIFEST_NOT_A_FILE`，读不出 → `MANIFEST_UNREADABLE`；然后扫描目录，链接 → `LINK_IN_RELEASE`，其他类型 → `UNSUPPORTED_TYPE`；只对 `files` 里的条目 `readFileSync` 并计算 SHA256，与 manifest 逐条比对。
- `buildRelease()` 先拒绝非空目录；同 commit 的既有合法发布只 verify 并 `reused:true`；否则在 `.staging-*` 构建、`verifyRelease` 通过后才 `rename` 到目标；失败时 staging 保留且永远不是有效发布物。
- `sha256()` 与 `digestEntries()` 定义聚合算法：按 path 排序的 `sha256 bytes path` 行拼接后再 SHA256。

### `sha256` — probe/tools/g364-release.js:35-37

```js
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}
```

### `digestEntries` — probe/tools/g364-release.js:39-45

```js
export function digestEntries(entries) {
  const lines = entries
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => `${e.sha256} ${e.bytes} ${e.path}`)
  return sha256(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
}
```

### `scanRelease` — probe/tools/g364-release.js:180-191

```js
function scanRelease(root, base = root, acc = { files: [], links: [], unsupported: [] }) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const rel = relative(root, abs).split('\\').join('/')
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) acc.links.push({ path: rel })
    else if (st.isDirectory()) scanRelease(root, abs, acc)
    else if (st.isFile()) acc.files.push(rel)
    else acc.unsupported.push({ path: rel })
  }
  return acc
}
```

### `readManifest` — probe/tools/g364-release.js:193-195

```js
export function readManifest(dir, manifestPath = join(dir, MANIFEST_FILE)) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}
```

### `verifyRelease` — probe/tools/g364-release.js:202-256

```js
export function verifyRelease({ dir, manifest: given }) {
  let manifest = given
  if (!manifest) {
    let manifestStat
    try {
      manifestStat = lstatSync(join(dir, MANIFEST_FILE))
    } catch {
      return { ok: false, reasons: [{ code: 'MANIFEST_MISSING' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    if (manifestStat.isSymbolicLink()) {
      return { ok: false, reasons: [{ code: 'MANIFEST_SYMLINK' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    if (!manifestStat.isFile()) {
      return { ok: false, reasons: [{ code: 'MANIFEST_NOT_A_FILE' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    try {
      manifest = readManifest(dir)
    } catch {
      return { ok: false, reasons: [{ code: 'MANIFEST_UNREADABLE' }], fileCount: 0, totalBytes: 0, digest: null }
    }
  }
  const reasons = []
  const actual = []
  const present = new Set()
  const scan = scanRelease(dir)
  for (const link of scan.links) reasons.push({ code: 'LINK_IN_RELEASE', path: link.path })
  for (const other of scan.unsupported) reasons.push({ code: 'UNSUPPORTED_TYPE', path: other.path })
  for (const file of scan.files) {
    if (file === MANIFEST_FILE) continue
    present.add(file)
    const bytes = readFileSync(join(dir, file))
    actual.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
  }
  const expected = new Map(manifest.files.map((f) => [f.path, f]))
  for (const entry of manifest.files) {
    if (!present.has(entry.path)) reasons.push({ code: 'FILE_MISSING', path: entry.path })
    else {
      const found = actual.find((a) => a.path === entry.path)
      if (found.sha256 !== entry.sha256 || found.bytes !== entry.bytes) {
        reasons.push({ code: 'FILE_MODIFIED', path: entry.path })
      }
    }
  }
  for (const file of present) if (!expected.has(file)) reasons.push({ code: 'FILE_EXTRA', path: file })
  if (actual.length !== manifest.fileCount) reasons.push({ code: 'COUNT_MISMATCH' })
  const digest = digestEntries(actual)
  if (digest !== manifest.digest) reasons.push({ code: 'DIGEST_MISMATCH' })
  return {
    ok: reasons.length === 0,
    reasons,
    fileCount: actual.length,
    totalBytes: actual.reduce((sum, e) => sum + e.bytes, 0),
    digest,
  }
}
```

### `buildRelease` — probe/tools/g364-release.js:117-173

```js
export function buildRelease({ repo, commit, outDir, files: override }) {
  const full = normalizeCommit(repo, commit)
  const files = listReleaseFiles(repo, full, override)

  let exists = false
  try {
    exists = statSync(outDir).isDirectory()
  } catch {
    exists = false
  }
  if (exists) {
    const present = readdirSync(outDir)
    if (present.length === 0) {
      rmSync(outDir, { recursive: true, force: true })
    } else {
      const check = verifyRelease({ dir: outDir })
      if (check.ok && readManifest(outDir).sourceCommit === full) {
        return { outDir, manifest: readManifest(outDir), reused: true }
      }
      throw new Error(`refusing to build into a non-empty directory: ${outDir}`)
    }
  }

  const staging = `${outDir}${STAGING_MARK}${process.pid}-${Date.now().toString(36)}`
  mkdirSync(staging, { recursive: true })
  try {
    const entries = []
    for (const file of files) {
      const bytes = readCommitFile(repo, full, file)
      const target = join(staging, file)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, bytes)
      entries.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
    }
    const manifest = {
      schema: SCHEMA,
      generator: 'probe/tools/g364-release.js',
      sourceCommit: full,
      commitTime: commitTime(repo, full),
      releaseRoot: PREFIX.slice(0, -1),
      fileCount: entries.length,
      totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
      digest: digestEntries(entries),
      files: entries,
    }
    writeFileSync(join(staging, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
    const check = verifyRelease({ dir: staging })
    if (!check.ok) throw new Error(`built release failed verification: ${check.reasons[0]?.code ?? 'unknown'}`)
    renameSync(staging, outDir)
    return { outDir, manifest, reused: false }
  } catch (error) {
    // Leave the staging dir in place on purpose: it is visibly `.staging-*` and
    // fails verifyRelease, which is exactly how an interrupted build is told
    // apart from a publishable release.
    throw error
  }
}
```

