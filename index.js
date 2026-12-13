/**
 * Host half of the ChatGPT panel bundle.
 *
 * DSH's built-in Browser tab is a leased Electron <webview>: it renders the real
 * top-level page (so `X-Frame-Options` never matters), but the main process never
 * calls `session.setProxy`, so that tab follows Chromium's *system* proxy. A
 * Client plugin runs in the renderer and cannot reach `session` either.
 *
 * So this bundle wires the tab to the local smart proxy (dsh-proxy-router, mihomo
 * on 127.0.0.1:7891) through the only knob every Chromium network stack honours:
 * the Windows auto-config (PAC) script. The script is scoped — only OpenAI-owned
 * hosts take the proxy, everything else stays DIRECT — and it is served from a
 * loopback port so it is always reachable while DSH runs.
 *
 * Enabling rewrites HKCU\...\Internet Settings\AutoConfigURL; the previous value
 * (normally none) is saved first and restored when the panel is switched off, the
 * bundle is unloaded, or the Host exits, so nothing is left behind.
 */
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

import { installBridge } from './bridge-host.js'

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const ROUTE = '/plugins/dsh-chatgpt-panel/status'
const PAC_PATH = '/proxy.pac'
/** Handoff channel between the panel's 启动 button and the ChatGPT project chat. */
const COLLAB_ROUTE = '/plugins/dsh-chatgpt-panel/collab'
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const STATE_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'chatgpt-panel')
const STATE_PATH = join(STATE_DIR, 'state.json')
/** dsh-proxy-router's own state, read only to find mihomo's control API. */
const ROUTER_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'proxy-router')

const DEFAULTS = {
  /** Opened top-level in DSH's Browser tab. */
  site: 'https://chatgpt.com/',
  /** Where dsh-proxy-router's mihomo kernel listens (mixed HTTP/SOCKS). */
  proxyHost: '127.0.0.1',
  proxyPort: 7891,
  /** Loopback port that serves the PAC script; must stay stable across restarts. */
  pacPort: 17891,
  /**
   * How much of the network the PAC script hands to the proxy:
   *   'openai' — only the OpenAI-owned hosts below plus any user-added hosts;
   *   'all'    — every host, letting mihomo apply its own GEOIP,CN split so
   *              Chinese sites still go direct while foreign ones take the proxy.
   */
  mode: 'openai',
  /**
   * Hosts routed through the proxy. Matched as exact name or dot-suffix, so
   * "openai.com" also covers "auth.openai.com" and never matches "notopenai.com".
   */
  domains: [
    'chatgpt.com',
    'chat.com',
    'openai.com',
    'oaistatic.com',
    'oaiusercontent.com',
    'openai.org',
    'sora.com',
    'chatgpt.livekit.cloud',
    /**
     * Third-party sign-in. ChatGPT's "Continue with Google" popup lives on
     * accounts.google.com, which does not answer at all on this network, so the
     * targeted scope has to carry Google's sign-in hosts as well or the popup
     * dies with ERR_CONNECTION_TIMED_OUT. Apple and Microsoft sign-in already
     * work directly and stay out of the list.
     */
    'accounts.google.com',
    'accounts.youtube.com',
    'apis.google.com',
    'gstatic.com',
    'googleusercontent.com',
    'idmsa.apple.com',
    'appleid.apple.com',
  ],
  /**
   * Git repo the 启动 button packages. Empty means "walk up from this plugin
   * until a .git appears", which is right for the linked local checkout; a
   * copied install can point at its own repo here.
   */
  collabRepo: '',
  /** ChatGPT project conversation the handoff package is delivered to. */
  collabConversationId: '6b1cbab3-cb28-83ee-a151-af7825b52915',
}

/**
 * Which site the sidebar entry opens, and — for the targeted proxy scope — which
 * hosts that site needs. `hosts: null` means "use the configured `domains` above",
 * so a user who edited the ChatGPT host list keeps that list. Every non-ChatGPT
 * target carries the third-party sign-in hosts its popup needs, because on this
 * network those popups only work through the node.
 */
const TARGETS = {
  chatgpt: { label: 'ChatGPT', site: 'https://chatgpt.com/', hosts: null },
  grok: {
    label: 'Grok',
    site: 'https://grok.com/',
    hosts: [
      'grok.com',
      'x.ai',
      'api.x.ai',
      'accounts.x.ai',
      'grok.x.ai',
      'x.com',
      'twitter.com',
      't.co',
      'twimg.com',
      'abs.twimg.com',
      'api.x.com',
      'pbs.twimg.com',
      'video.twimg.com',
      'accounts.google.com',
      'apis.google.com',
      'gstatic.com',
      'googleusercontent.com',
    ],
  },
  x: {
    label: 'X',
    site: 'https://x.com/',
    hosts: [
      'x.com',
      'twitter.com',
      't.co',
      'twimg.com',
      'abs.twimg.com',
      'api.x.com',
      'pbs.twimg.com',
      'video.twimg.com',
      'accounts.google.com',
      'apis.google.com',
      'gstatic.com',
      'googleusercontent.com',
    ],
  },
  /**
   * Gemini rides on the same Google account the panel's other sites already use:
   * the built-in browser keeps one persistent partition, so an existing
   * accounts.google.com session signs gemini.google.com in without a second
   * password. Only the Gemini app hosts and Google's static/sign-in hosts are
   * routed through the proxy; the rest of google.com stays direct.
   */
  gemini: {
    label: 'Gemini',
    site: 'https://gemini.google.com/',
    hosts: [
      'gemini.google.com',
      'aistudio.google.com',
      'bard.google.com',
      'www.google.com',
      'googleapis.com',
      'accounts.google.com',
      'accounts.youtube.com',
      'apis.google.com',
      'gstatic.com',
      'googleusercontent.com',
    ],
  },
}

const targetIdOf = (state) =>
  typeof state?.target === 'string' && Object.prototype.hasOwnProperty.call(TARGETS, state.target)
    ? state.target
    : 'chatgpt'

/** The URL the sidebar entry should open for the current target. */
const siteOf = (config, state) => {
  const info = TARGETS[targetIdOf(state)]
  return typeof info?.site === 'string' && info.site !== '' ? info.site : config.site
}

/** PowerShell that pokes WinINET so non-Chromium apps re-read the settings. */
const NOTIFY_SCRIPT = [
  'Add-Type -Namespace DshProxy -Name WinInet -MemberDefinition',
  '\'[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);\';',
  '[void][DshProxy.WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0);',
  '[void][DshProxy.WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)',
].join(' ')

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeState(patch) {
  const next = { ...readState(), ...patch }
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(STATE_PATH, JSON.stringify(next, null, 2))
  return next
}

function reg(args) {
  try {
    const out = execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return { ok: true, out: out ?? '', error: '' }
  } catch (error) {
    const stderr = error?.stderr === undefined ? '' : String(error.stderr)
    return { ok: false, out: '', error: stderr.trim() || String(error?.message ?? error) }
  }
}

/** Read the whole Internet Settings key into { name: { type, value } }. */
function readSettings() {
  const result = reg(['query', REG_KEY])
  const map = {}
  if (!result.ok) return map
  for (const line of result.out.split(/\r?\n/)) {
    const match = /^ {4}(\S+) {2,}(REG_[A-Z_]+) {2,}(.*)$/.exec(line)
    if (match !== null) map[match[1]] = { type: match[2], value: match[3] }
  }
  return map
}

function setRegValue(name, value) {
  return reg(['add', REG_KEY, '/v', name, '/t', 'REG_SZ', '/d', String(value), '/f'])
}

function deleteRegValue(name) {
  return reg(['delete', REG_KEY, '/v', name, '/f'])
}

function notifyWinInet() {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', NOTIFY_SCRIPT], {
      windowsHide: true,
      timeout: 8000,
    })
  } catch {
    /* best effort: Chromium watches the registry key itself */
  }
}

function notifyWinInetLater() {
  try {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', NOTIFY_SCRIPT], {
      windowsHide: true,
      timeout: 8000,
    }, () => {})
  } catch {
    /* best effort */
  }
}

/** The stable part of our auto-config URL. */
function pacBaseOf(config) {
  return `http://127.0.0.1:${config.pacPort}${PAC_PATH}`
}

/**
 * Chromium downloads a PAC script once and keeps it for the lifetime of the
 * network context; it only fetches again when the auto-config URL itself
 * changes. The scope therefore rides along as a revision in the query string,
 * so switching the scope takes effect without restarting the browser.
 */
function pacUrlOf(config, state) {
  const rev = Number(state?.rev)
  return `${pacBaseOf(config)}?v=${Number.isFinite(rev) && rev > 0 ? Math.trunc(rev) : 0}`
}

/** Is this auto-config value one of ours (any revision)? */
function isPacUrl(config, value) {
  return typeof value === 'string' && value.startsWith(pacBaseOf(config))
}

/** The proxy scope: 'openai' = listed hosts only, 'all' = everything. */
function pacModeOf(state) {
  return state.mode === 'all' ? 'all' : 'openai'
}

/** The current target's hosts, plus whatever the user added from the panel. */
function listHosts(config, state) {
  const info = TARGETS[targetIdOf(state)]
  const base = Array.isArray(info?.hosts) ? info.hosts : config.domains
  const extra = Array.isArray(state.hosts) ? state.hosts : []
  const seen = new Set()
  const out = []
  for (const candidate of [...base, ...extra]) {
    const name = String(candidate ?? '').trim().toLowerCase()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

function pacText(config, state) {
  const mode = pacModeOf(state)
  const viaProxy = `PROXY ${config.proxyHost}:${config.proxyPort}; DIRECT`
  const lines = [
    '// Served by @local/dsh-chatgpt-panel.',
    mode === 'all'
      ? '// Every host takes the local smart proxy; the proxy keeps Chinese traffic direct itself.'
      : '// Listed hosts take the local smart proxy; every other host stays direct.',
    'function FindProxyForURL(url, host) {',
    `  var viaProxy = ${JSON.stringify(viaProxy)};`,
    '  host = String(host || "").toLowerCase();',
    '  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "DIRECT";',
  ]
  if (mode === 'all') {
    lines.push('  if (isPlainHostName(host)) return "DIRECT";')
    lines.push('  return viaProxy;')
  } else {
    const names = listHosts(config, state).map((name) => JSON.stringify(name)).join(', ')
    lines.push(`  var names = [${names}];`)
    lines.push('  for (var index = 0; index < names.length; index += 1) {')
    lines.push('    var name = names[index];')
    lines.push('    if (host === name || dnsDomainIs(host, "." + name)) return viaProxy;')
    lines.push('  }')
    lines.push('  return "DIRECT";')
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

function portOpen(host, port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => settle(true))
    socket.once('timeout', () => settle(false))
    socket.once('error', () => settle(false))
  })
}

/** One real request through the loopback proxy, so "reachable" is not a guess. */
function probeSite(config) {
  return new Promise((resolve) => {
    const args = [
      '-sS', '-m', '12', '-o', 'NUL', '-w', '%{http_code}',
      '-x', `http://${config.proxyHost}:${config.proxyPort}`,
      config.site,
    ]
    execFile('curl.exe', args, { windowsHide: true, timeout: 20000 }, (error, stdout) => {
      const status = String(stdout ?? '').trim()
      resolve({
        ok: error === null && /^[23]/.test(status),
        status,
        error: error === null ? '' : String(error.message ?? error),
      })
    })
  })
}

/** Turn user input ("example.com", "https://a/b", "a.com/x?y=1") into a probeable URL. */
function normalizeTarget(input) {
  const raw = String(input ?? '').trim()
  if (raw === '') return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname === '') return null
  return parsed
}

/** Time one real request and report its status code, through a route or around it. */
function curlStatus(url, proxy) {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    const args = ['-sS', '-m', proxy === '' ? '10' : '12', '-o', 'NUL', '-w', '%{http_code}']
    if (proxy === '') args.push('--noproxy', '*')
    else args.push('-x', proxy)
    args.push(url)
    execFile('curl.exe', args, { windowsHide: true, timeout: 22000 }, (error, stdout) => {
      const status = String(stdout ?? '').trim()
      const code = status === '' ? 0 : Number(status)
      resolve({
        ok: error === null && code >= 200 && code < 400,
        status,
        code,
        ms: Date.now() - startedAt,
        error: error === null ? '' : String(error.message ?? error),
      })
    })
  })
}

/** Ask both routes the same question so the panel can show the difference. */
async function probeTarget(config, url) {
  const [direct, proxied] = await Promise.all([
    curlStatus(url, ''),
    curlStatus(url, `http://${config.proxyHost}:${config.proxyPort}`),
  ])
  let verdict = 'none'
  if (direct.ok === true && proxied.ok === true) verdict = 'both'
  else if (direct.ok === true) verdict = 'direct'
  else if (proxied.ok === true) verdict = 'proxy'
  return { url, direct, proxy: proxied, verdict }
}

/** Would the current PAC scope send this hostname through the proxy? */
function hostCovered(config, state, hostname) {
  if (pacModeOf(state) === 'all') return true
  const host = String(hostname ?? '').toLowerCase()
  return listHosts(config, state).some((name) => host === name || host.endsWith('.' + name))
}

function createPacServer(config) {
  return createServer((req, res) => {
    const path = String(req.url ?? '/').split('?')[0]
    if (path === PAC_PATH) {
      // Re-read the state on every fetch so switching the scope applies at once.
      const body = pacText(config, readState())
      res.writeHead(200, {
        'content-type': 'application/x-ns-proxy-autoconfig',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      res.end(body)
      return
    }
    if (path === '/health') {
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
}

/** Trimmed git output; a missing git or repo degrades the brief, never throws. */
function git(repo, args) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim()
  } catch {
    return ''
  }
}

/** Nearest ancestor of `start` that looks like a git work tree (a worktree's `.git` is a file). */
function findRepo(start) {
  let dir = start
  try {
    dir = realpathSync(start)
  } catch {
    dir = start
  }
  for (let depth = 0; depth < 12; depth += 1) {
    try {
      const marker = statSync(join(dir, '.git'))
      if (marker.isDirectory() || marker.isFile()) return dir
    } catch {
      /* keep walking */
    }
    const parent = dirname(dir)
    if (parent === dir || parent === '') break
    dir = parent
  }
  const top = git(start, ['rev-parse', '--show-toplevel'])
  return top === '' ? '' : top
}

function collabRepo(config) {
  const configured = typeof config.collabRepo === 'string' ? config.collabRepo.trim() : ''
  if (configured !== '') return configured
  return findRepo(PLUGIN_DIR) || findRepo(process.cwd())
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function readRequestBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * What the 启动 button hands to GPT: enough state for a review without dumping
 * the whole workspace — branch, HEAD, recent commits, uncommitted files, and
 * the repo's own "next task" note when present.
 */
function buildBrief(config) {
  const repo = collabRepo(config)
  if (repo === '') {
    return { ok: false, error: '找不到 git 仓库：请在插件配置里设置 collabRepo' }
  }
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']) || '(未知分支)'
  const head = git(repo, ['log', '-1', '--format=%h %s']) || '(没有提交)'
  const recent = git(repo, ['log', '-5', '--format=- %h %s']).split('\n').filter((line) => line !== '')
  const status = git(repo, ['status', '--short'])
  const statusLines = status === '' ? [] : status.split('\n').slice(0, 25)
  let next = ''
  try {
    next = readFileSync(join(repo, 'docs', 'COLLAB-NEXT.md'), 'utf8').trim()
  } catch {
    next = ''
  }
  const lines = [
    '# DSH → GPT 协作交接包',
    '',
    `时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    `仓库：${repo}`,
    `分支：${branch}`,
    `HEAD：${head}`,
    `工作区：${status === '' ? '干净，没有未提交改动' : statusLines.length + ' 个文件有未提交改动'}`,
    '',
    '最近提交：',
    ...(recent.length > 0 ? recent : ['- （暂无）']),
  ]
  if (statusLines.length > 0) {
    lines.push('', '未提交改动：', '```', ...statusLines, '```')
  }
  lines.push('', '当前待办：', next === '' ? '（未填写；要补充就在仓库 docs/COLLAB-NEXT.md 写一段）' : next)
  lines.push(
    '',
    '请基于以上状态回答，不要复述交接包：',
    '1) 下一步该做什么（按优先级，最多 5 条，每条一句话）；',
    '2) 每一项的验收标准；',
    '3) 现在不要做什么、有哪些风险。',
  )
  return {
    ok: true,
    text: lines.join('\n'),
    repo,
    branch,
    head,
    dirty: status !== '',
    conversationId: typeof config.collabConversationId === 'string' ? config.collabConversationId : '',
  }
}

/** The newest recorded exchange, so the panel shows the last guidance after a reload. */
function latestCollab(config) {
  const repo = collabRepo(config)
  if (repo === '') return { ok: true, reply: '', at: '' }
  const dir = join(repo, 'docs', 'collab')
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort()
  } catch {
    return { ok: true, reply: '', at: '' }
  }
  if (names.length === 0) return { ok: true, reply: '', at: '' }
  const file = names[names.length - 1]
  let content = ''
  try {
    content = readFileSync(join(dir, file), 'utf8')
  } catch {
    return { ok: true, reply: '', at: '' }
  }
  const marker = '## GPT 指导'
  const index = content.indexOf(marker)
  return {
    ok: true,
    reply: index === -1 ? '' : content.slice(index + marker.length).trim(),
    at: file.replace(/\.md$/, ''),
    file,
  }
}

export function apply(ctx, config) {
  const resolved = { ...DEFAULTS, ...(config ?? {}) }

  // The bridge shares this bundle's sidebar webview and its loopback web server.
  installBridge(ctx)

  let server = null
  let pacError = ''

  const startPac = () => {
    if (server !== null) return
    const next = createPacServer(resolved)
    next.on('error', (error) => {
      pacError = String(error?.message ?? error)
      console.error('[chatgpt-panel] the PAC server could not listen: ' + pacError)
    })
    next.listen(resolved.pacPort, '127.0.0.1', () => {
      pacError = ''
    })
    server = next
  }

  const pacServing = () => server !== null && server.listening === true

  /** Point the Windows auto-config setting at our PAC script, remembering the old value. */
  const enableProxy = async () => {
    if (process.platform !== 'win32') throw new Error('系统代理设置目前只支持 Windows')
    startPac()
    if (!pacServing()) {
      await new Promise((resolve) => setTimeout(resolve, 350))
      if (!pacServing()) throw new Error(`PAC 脚本服务没有启动：${pacError === '' ? `端口 ${resolved.pacPort} 不可用` : pacError}`)
    }
    const current = readSettings()
    if (readState().backup === undefined) {
      writeState({
        backup: {
          autoConfigUrl: current.AutoConfigURL?.value ?? null,
          proxyEnable: current.ProxyEnable?.value ?? null,
          proxyServer: current.ProxyServer?.value ?? null,
        },
      })
    }
    const target = pacUrlOf(resolved, readState())
    const write = setRegValue('AutoConfigURL', target)
    if (!write.ok) throw new Error('写入系统代理设置失败：' + write.error)
    notifyWinInetLater()
    const after = readSettings()
    if (after.AutoConfigURL?.value !== target) {
      throw new Error('系统代理设置没有生效，可能被组策略锁定（AutoConfigURL 仍为 ' + (after.AutoConfigURL?.value ?? '空') + '）')
    }
    writeState({ enabled: true, updatedAt: new Date().toISOString() })
  }

  /** Put the previously captured auto-config value back. */
  const disableProxy = (sync) => {
    if (process.platform !== 'win32') return { restored: false, reason: 'not-windows' }
    const state = readState()
    const backup = state.backup ?? {}
    const current = readSettings()
    const currentUrl = current.AutoConfigURL?.value ?? null
    let restored = true
    if (isPacUrl(resolved, currentUrl)) {
      if (typeof backup.autoConfigUrl === 'string' && backup.autoConfigUrl !== '') {
        const write = setRegValue('AutoConfigURL', backup.autoConfigUrl)
        restored = write.ok
        if (!write.ok) console.error('[chatgpt-panel] restore failed: ' + write.error)
      } else {
        const removed = deleteRegValue('AutoConfigURL')
        // "unable to find" simply means there is nothing left to undo.
        restored = removed.ok || !/unable to find/i.test(removed.error)
        if (!restored) console.error('[chatgpt-panel] restore failed: ' + removed.error)
      }
    }
    writeState({ enabled: false, updatedAt: new Date().toISOString() })
    if (sync) notifyWinInet()
    else notifyWinInetLater()
    return { restored, previous: currentUrl }
  }

  const snapshot = async () => {
    const current = readSettings()
    const state = readState()
    const currentUrl = current.AutoConfigURL?.value ?? null
    return {
      ok: true,
      platform: process.platform,
      site: siteOf(resolved, state),
      target: targetIdOf(state),
      targets: Object.entries(TARGETS).map(([id, info]) => ({ id, label: info.label, site: info.site })),
      proxy: {
        host: resolved.proxyHost,
        port: resolved.proxyPort,
        running: await portOpen(resolved.proxyHost, resolved.proxyPort),
      },
      pac: {
        url: pacUrlOf(resolved, state),
        base: pacBaseOf(resolved),
        serving: pacServing(),
        enabled: isPacUrl(resolved, currentUrl),
        configured: currentUrl,
        wanted: state.enabled === true,
        backup: state.backup ?? null,
      },
      scope: pacModeOf(state),
      domains: listHosts(resolved, state),
      builtinDomains: TARGETS[targetIdOf(state)].hosts ?? resolved.domains,
      hosts: Array.isArray(state.hosts) ? state.hosts : [],
      egress: await egressOf(),
    }
  }

  /**
   * The PAC body just changed: bump the revision so Chromium refetches the
   * script, and repoint the auto-config URL when it is currently ours.
   */
  const touchPac = () => {
    const state = readState()
    const rev = Number(state.rev)
    const next = writeState({
      rev: Number.isFinite(rev) ? Math.trunc(rev) + 1 : 1,
      updatedAt: new Date().toISOString(),
    })
    if (process.platform !== 'win32') return
    const current = readSettings()
    if (!isPacUrl(resolved, current.AutoConfigURL?.value)) return
    const write = setRegValue('AutoConfigURL', pacUrlOf(resolved, next))
    if (!write.ok) {
      console.error('[chatgpt-panel] could not repoint the PAC URL: ' + write.error)
      return
    }
    notifyWinInetLater()
  }

  /** Remember one user-chosen host in the proxy scope. */
  const addHost = (input) => {
    const parsed = normalizeTarget(input)
    const host = parsed === null ? '' : parsed.hostname.toLowerCase().replace(/^www\./, '')
    const state = readState()
    const hosts = Array.isArray(state.hosts) ? [...state.hosts] : []
    if (host === '') return { ok: false, error: '地址不合法，请填 example.com 这种形式' }
    if (!hosts.includes(host)) hosts.push(host)
    writeState({ hosts })
    touchPac()
    return { ok: true, host, hosts }
  }

  const removeHost = (host) => {
    const name = String(host ?? '').trim().toLowerCase()
    const state = readState()
    const hosts = (Array.isArray(state.hosts) ? state.hosts : []).filter((item) => item !== name)
    writeState({ hosts })
    touchPac()
    return { ok: true, hosts }
  }

  const setScope = (mode) => {
    const next = mode === 'all' ? 'all' : 'openai'
    if (pacModeOf(readState()) !== next) {
      writeState({ mode: next })
      touchPac()
    }
    return { ok: true, scope: next }
  }

  /** Choose which site the sidebar entry opens; also swaps the targeted host list. */
  const setTarget = (value) => {
    const id = String(value ?? '').trim().toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(TARGETS, id)) {
      return { ok: false, error: '不认识的站点：' + String(value ?? '') }
    }
    if (targetIdOf(readState()) !== id) {
      writeState({ target: id, updatedAt: new Date().toISOString() })
      // The PAC body lists that target's hosts, so Chromium must refetch it.
      touchPac()
    }
    return { ok: true, target: id }
  }

  /**
   * mihomo's control endpoint, discovered from dsh-proxy-router's own files: the
   * port from the generated config, the secret from the plugin's state. Both are
   * re-read on every call because refreshing the subscription rewrites them.
   */
  const readKernel = () => {
    let port = 9091
    let secret = ''
    try {
      const yaml = readFileSync(join(ROUTER_DIR, 'config.yaml'), 'utf8')
      const line = yaml.split(/\r?\n/).find((item) => /^\s*external-controller\s*:/.test(item))
      const match = line === undefined ? null : /:([0-9]+)\s*$/.exec(line.trim())
      if (match !== null && Number(match[1]) > 0) port = Number(match[1])
    } catch {
      /* no config yet: the kernel is not running either */
    }
    try {
      const state = JSON.parse(readFileSync(join(ROUTER_DIR, 'state.json'), 'utf8'))
      if (typeof state.apiSecret === 'string') secret = state.apiSecret
    } catch {
      /* no secret: the control API answers without auth only if none is configured */
    }
    return { port, secret }
  }

  const kernelCall = async (path, init) => {
    const { port, secret } = readKernel()
    const headers = { accept: 'application/json' }
    if (secret !== '') headers.authorization = 'Bearer ' + secret
    const response = await fetch('http://127.0.0.1:' + port + path, {
      ...init,
      headers: { ...headers, ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw new Error('代理内核接口 ' + path + ' 返回 ' + response.status)
    const text = await response.text()
    return text === '' ? null : JSON.parse(text)
  }

  /**
   * mihomo's `mode: global` routes through the GLOBAL selector, and that selector
   * ships pointing at DIRECT. Flipping the mode alone therefore keeps every
   * request on the real network path, so global mode has to drag GLOBAL onto a
   * real proxy group too, otherwise "everything via node" silently means nothing.
   */
  const selectorOf = async (name) => {
    try {
      const all = await kernelCall('/proxies')
      const entry = all?.proxies?.[name]
      if (entry === undefined) return null
      const now = typeof entry.now === 'string' ? entry.now : ''
      const list = Array.isArray(entry.all) ? entry.all : []
      const resolved = typeof all?.proxies?.[now]?.now === 'string' ? all.proxies[now].now : ''
      return { now, all: list, resolved }
    } catch {
      return null
    }
  }

  const pickGlobalVia = (global) => {
    if (global === null) return undefined
    if (global.now !== '' && global.now !== 'DIRECT' && global.now !== 'REJECT') return global.now
    if (global.all.includes('PROXY')) return 'PROXY'
    return global.all.find((item) => item !== 'DIRECT' && item !== 'REJECT')
  }

  /**
   * Whether the kernel splits by domain (rule: Chinese sites direct, foreign ones
   * through the node) or sends everything through the node (global).
   */
  const egressOf = async () => {
    try {
      const configs = await kernelCall('/configs')
      const mode = configs?.mode === 'global' ? 'global' : 'rule'
      let via
      let viaNode
      if (mode === 'global') {
        const global = await selectorOf('GLOBAL')
        via = global?.now ?? ''
        viaNode = global?.resolved ?? ''
      }
      return {
        available: true,
        mode,
        tun: configs?.tun?.enable === true,
        ipv6: configs?.ipv6 === true,
        via,
        viaNode,
      }
    } catch (error) {
      return { available: false, error: String(error?.message ?? error) }
    }
  }

  const setEgress = async (mode) => {
    const next = mode === 'global' ? 'global' : 'rule'
    await kernelCall('/configs', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: next }),
    })
    if (next === 'global') {
      const target = pickGlobalVia(await selectorOf('GLOBAL'))
      if (target !== undefined) {
        await kernelCall('/proxies/GLOBAL', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: target }),
        })
      }
    }
    return next
  }

  // The PAC endpoint must answer before the setting can point at it.
  startPac()

  // A previous run left the panel switched on: re-apply, because the registry may
  // have been restored when the last Host exited.
  if (readState().enabled === true && process.platform === 'win32') {
    setTimeout(() => {
      const current = readSettings()
      const target = pacUrlOf(resolved, readState())
      if (current.AutoConfigURL?.value === target) return
      enableProxy().catch((error) => {
        console.error('[chatgpt-panel] could not re-apply the proxy setting: ' + String(error?.message ?? error))
      })
    }, 1200)
  }

  // The browser half renders the card and drives the setting through this route.
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        async handler(req, res) {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const action = url.searchParams.get('action') ?? 'snapshot'
          let payload
          try {
            if (action === 'enable') {
              await enableProxy()
              payload = await snapshot()
            } else if (action === 'disable') {
              disableProxy(false)
              payload = await snapshot()
            } else if (action === 'probe') {
              const target = normalizeTarget(url.searchParams.get('url') ?? siteOf(resolved, readState()))
              if (target === null) {
                payload = { ...(await snapshot()), ok: false, error: '地址不合法，请填 example.com 这种形式' }
              } else {
                const state = readState()
                payload = {
                  ...(await snapshot()),
                  probe: {
                    ...(await probeTarget(resolved, target.href)),
                    host: target.hostname.toLowerCase(),
                    covered: hostCovered(resolved, state, target.hostname),
                  },
                }
              }
            } else if (action === 'scope') {
              setScope(url.searchParams.get('mode') ?? 'openai')
              payload = await snapshot()
            } else if (action === 'target') {
              const applied = setTarget(url.searchParams.get('value') ?? 'chatgpt')
              payload = applied.ok === false ? { ...(await snapshot()), ok: false, error: applied.error } : await snapshot()
            } else if (action === 'egress') {
              await setEgress(url.searchParams.get('mode') ?? 'rule')
              payload = await snapshot()
            } else if (action === 'add') {
              const added = addHost(url.searchParams.get('domain') ?? '')
              payload = { ...(await snapshot()), added }
            } else if (action === 'remove') {
              const removed = removeHost(url.searchParams.get('domain') ?? '')
              payload = { ...(await snapshot()), removed }
            } else {
              payload = await snapshot()
            }
          } catch (error) {
            payload = { ok: false, error: String(error?.message ?? error) }
          }
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(payload))
        },
      })
      return () => dispose()
    }, 'chatgpt-panel: status route')
  })

  // The 启动 button: GET returns the handoff package, POST records the exchange
  // so the guidance is on disk next to the work it describes.
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: COLLAB_ROUTE,
        async handler(req, res) {
          let payload
          try {
            if (req.method === 'POST') {
              const body = JSON.parse((await readRequestBody(req)) || '{}')
              const repo = collabRepo(resolved)
              if (repo === '') throw new Error('找不到 git 仓库：请在插件配置里设置 collabRepo')
              const dir = join(repo, 'docs', 'collab')
              mkdirSync(dir, { recursive: true })
              const file = join(dir, `${stamp()}.md`)
              const text = [
                `# 协作交接记录 ${stamp()}`,
                '',
                `- requestId：${String(body.requestId ?? '')}`,
                `- 会话：${String(body.conversationId ?? '')}`,
                '',
                '## 交接包',
                '',
                String(body.brief ?? '').trim(),
                '',
                '## GPT 指导',
                '',
                String(body.reply ?? '').trim(),
                '',
              ].join('\n')
              writeFileSync(file, text, 'utf8')
              payload = { ok: true, file }
            } else {
              const url = new URL(req.url ?? '/', 'http://127.0.0.1')
              const action = url.searchParams.get('action') ?? 'brief'
              const withProject = (() => {
                const projectId = String(url.searchParams.get('project') ?? '').trim()
                if (projectId === '') return resolved
                try {
                  const file = join(STATE_DIR, 'bridge', 'projects.json')
                  const parsed = JSON.parse(readFileSync(file, 'utf8'))
                  const list = Array.isArray(parsed) ? parsed : parsed?.projects ?? []
                  const project = list.find((item) => item && item.id === projectId)
                  if (!project) return resolved
                  return {
                    ...resolved,
                    collabRepo: project.repo || resolved.collabRepo,
                    collabConversationId: project.conversationId || resolved.collabConversationId,
                  }
                } catch {
                  return resolved
                }
              })()
              payload = action === 'latest' ? latestCollab(withProject) : buildBrief(withProject)
            }
          } catch (error) {
            payload = { ok: false, error: String(error?.message ?? error) }
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(payload))
        },
      })
      return () => dispose()
    }, 'chatgpt-panel: collab route')
  })

  ctx.effect(() => () => {
    // Unloading the bundle must not leave a PAC URL that points at a dead port.
    try {
      if (readState().enabled === true && process.platform === 'win32') disableProxy(true)
    } catch (error) {
      console.error('[chatgpt-panel] could not restore the proxy setting: ' + String(error?.message ?? error))
    }
    if (server !== null) {
      try {
        server.close()
      } catch {
        /* already gone */
      }
      server = null
    }
  }, 'chatgpt-panel: pac server')

  // A graceful Host exit also restores the setting; a hard kill leaves the URL in
  // place, which only costs one failed PAC fetch before browsers fall back DIRECT.
  process.once('exit', () => {
    try {
      if (readState().enabled === true && process.platform === 'win32') disableProxy(true)
    } catch {
      /* exiting anyway */
    }
  })
}
