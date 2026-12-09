import { execFileSync } from 'node:child_process'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const lines = (text) => text.split(/\r?\n/).filter(Boolean)

const RUNTIME = [
  'probe/index.js', 'probe/client.js', 'probe/queue.js', 'probe/release-auth.js',
  'probe/v5-audit.js', 'probe/v5-endpoints.js', 'probe/v5-http.js',
  'probe/v5-release.js', 'probe/v5-status.js', 'probe/load-probe.js',
  'probe/build-identity.js', 'probe/build-identity.json',
  'probe/package.json', 'probe/cordis.patch.yml',
]
const categorize = (file) => {
  if (RUNTIME.includes(file)) return 'runtime'
  if (file.startsWith('probe/tools/')) return 'tools'
  if (file.startsWith('probe/test/') || file.startsWith('probe/test-spec/')) return 'tests'
  if (file.startsWith('docs/')) return 'docs'
  return 'other'
}

const candidates = [
  ['fe90881', 'G3.4 docs (T1 disk baseline)'],
  ['a213b06', 'G3.5 identity feature'],
  ['0526262', 'G3.5.1 identity TOCTOU fix'],
  ['c2cf9d3', 'G3.5.1 manifest for 0526262'],
  ['06e2576', 'G3.5.1 docs tip'],
  ['508440c', 'G3.6 deployment plan + tools'],
  ['553f9eb', 'G3.6.1 verification hardening'],
  ['6527951', 'G3.6.2 evidence hardening'],
  ['762c486', 'G3.6.4 release tooling'],
  ['021c296', 'G3.6.4.3.2 code fix (last code commit)'],
  ['4724e48', 'G3.6.4.3.2 docs tip'],
  ['cd9e42a', 'G3.6.5.1.10 docs tip (newest)'],
]

const out = []
out.push('# V5.2-G3.6.6-T2-PRE 静态审查证据')
out.push('')
out.push('命令：`git diff-tree --no-commit-id --name-only -r <sha>`，按 probe 运行时 / tools / tests / docs 分类。')
out.push('')
out.push('| commit | 说明 | 变更文件 | runtime | tools | tests | docs | other |')
out.push('|---|---|---:|---:|---:|---:|---:|---:|')
for (const [sha, label] of candidates) {
  let files = []
  try { files = lines(git('diff-tree', '--no-commit-id', '--name-only', '-r', sha)) } catch { files = [`ERROR ${sha}`] }
  const counts = { runtime: 0, tools: 0, tests: 0, docs: 0, other: 0 }
  for (const f of files) counts[categorize(f)] += 1
  out.push(`| ${sha} | ${label} | ${files.length} | ${counts.runtime} | ${counts.tools} | ${counts.tests} | ${counts.docs} | ${counts.other} |`)
}

out.push('')
out.push('## 运行时代码提交是否在 0526262 之后还有变化')
const runtimeAfter = git('log', '--oneline', '0526262..4724e48', '--', ...RUNTIME)
out.push(runtimeAfter ? runtimeAfter : '（空：0526262 之后没有任何 runtime 文件提交）')

out.push('')
out.push('## 关键路径树对比')
const pairs = [
  ['fe90881', '4724e48'], ['4724e48', 'cd9e42a'], ['06e2576', '4724e48'], ['0526262', 'c2cf9d3'],
]
for (const [a, b] of pairs) {
  const stat = git('diff', '--stat', a, b, '--', 'probe')
  out.push(`- \`${a}..${b}\` probe: ${stat ? stat.split('\n').pop().trim() : '无差异'}`)
}

out.push('')
out.push('## 祖先关系')
const anc = (a, b) => { try { execFileSync('git', ['merge-base', '--is-ancestor', a, b]); return true } catch { return false } }
for (const [a, b] of [['fe90881', '4724e48'], ['0526262', '4724e48'], ['06e2576', '4724e48'], ['4724e48', 'cd9e42a']]) {
  out.push(`- ${a} 是 ${b} 的祖先：${anc(a, b)}`)
}

console.log(out.join('\n'))
