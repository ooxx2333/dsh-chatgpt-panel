window.__ModuleLoader__.load({
  id: '@local/dsh-chatgpt-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Dictionary namespace owned by this plugin. */
    const NS = 'chatgptPanel';
    /** The id shared by the sidebar entry and the main panel it opens. */
    const PANEL_ID = 'chatgpt';
    /** Host route that owns the Windows proxy setting and the PAC server. */
    const STATUS = '/plugins/dsh-chatgpt-panel/status';
    /** The local smart proxy plugin's own route, read for the current exit node. */
    const PROXY_STATUS = '/plugins/dsh-proxy-router/status';
    const BRIDGE_STATE = '/plugins/dsh-chatgpt-panel/bridge/state';
    /** Handoff route behind the panel's 启动 button. */
    const COLLAB = '/plugins/dsh-chatgpt-panel/collab';
    const BRIDGE_ASK = '/plugins/dsh-chatgpt-panel/bridge/ask';
    const BRIDGE_JOBS = '/plugins/dsh-chatgpt-panel/bridge/jobs';
    /** R9: project store (name + repo + the ChatGPT conversation that belongs to it). */
    const PROJECTS = '/plugins/dsh-chatgpt-panel/bridge/projects';
    /** Force-close route: one click drops the waiting round instead of hanging 8 minutes. */
    const BRIDGE_CANCEL = '/plugins/dsh-chatgpt-panel/bridge/cancel';
    /** Where the panel remembers the GPT project/chat the user pasted. */
    const TARGET_KEY = 'dsh-chatgpt-panel:collab-target';
    /** How long 启动 waits for GPT's guidance before giving up. */
    const COLLAB_TIMEOUT_MS = 8 * 60 * 1000;
    /** This renderer's id: claims bridge jobs and binds a 启动 round to the window that started it. */
    const CLIENT_ID = 'c-' + Math.random().toString(36).slice(2, 10);
    /** Bumped whenever this file changes, so /state can prove which code the renderer loaded. */
    const BUILD = 'b183';
    /** How long the Browser tab may take to attach after the conversation returns. */
    const ATTACH_RETRY_MS = 150;
    const ATTACH_ATTEMPTS = 8;

    const zh = {
      panel: 'ChatGPT',
      title: 'ChatGPT',
      subtitle: 'chatgpt.com',
      checking: '正在检测智能代理…',
      needProxy: '打开 ChatGPT 需要先接到本地智能代理。',
      needProxyHint:
        '启用后只把 chatgpt.com / openai.com 等 OpenAI 域名交给 127.0.0.1 的代理，其他网站仍然直连；随时可以点「恢复系统代理」撤回。',
      coreDown: '代理内核没有运行，ChatGPT 打开后会连不上。',
      coreDownHint: '先在 设置 → 插件 → 智能代理 里刷新订阅或启动内核，再回来点「重新检测」。',
      pacOn: '智能代理已接入',
      pacOff: '智能代理未接入',
      coreUp: '代理内核运行中',
      coreDownPill: '代理内核未运行',
      exit: '当前出口',
      autoMode: '自动选速',
      pinnedMode: '已固定',
      enableOpen: '启用智能代理并打开',
      openNow: '打开 ChatGPT',
      restoring: '正在恢复…',
      restore: '恢复系统代理',
      recheck: '重新检测',
      enabling: '正在接通…',
      openExternal: '在系统浏览器中打开',
      failTitle: '没能打开 DSH 内置浏览器。',
      failHint: '先在左侧打开一个对话，再点 ChatGPT；也可以改用系统浏览器。',
      statusDown: '没能读到插件的代理状态。',
      retry: '重试',
      restored: '已恢复系统代理设置',
      enabled: '已接入智能代理',
      loginHint:
        '登录推荐邮箱 + 密码。想用 Google / Apple 账号登录，需要先打内置浏览器补丁（见安装说明）：打完第三方登录弹窗能正常打开，登录态也会跨重启保留；没打补丁时弹窗会被拦掉，登录状态也只活到本次运行结束。',
      routeHint: '代理节点由「智能代理」插件管理，可在 设置 → 插件 里换节点或刷新订阅。',
      scopeLabel: '代理范围',
      scopeOpenai: '仅该站点',
      scopeAll: '全部网站',
      scopeOpenaiHint: '只把该站点的域名（含它需要的登录域名）交给代理，其他网站直连。',
      scopeAllHint: '所有网站都交给代理，代理自己会让国内站点直连。',
      targetLabel: '打开站点',
      targetHint: '侧栏这张卡点「打开」时进哪个网站；「仅该站点」的代理范围也按它来定域名。',
      targetDone: '已切换打开站点',
      target_chatgpt: 'ChatGPT',
      target_grok: 'Grok',
      target_x: 'X.com',
      target_gemini: 'Gemini',
      egressLabel: '出网范围',
      egressRule: '按域名分流',
      egressGlobal: '全部走节点',
      egressRuleHint: '国内站点直连，国外站点走节点；国内网站看到的仍是你的真实 IP。',
      egressGlobalHint: '所有流量（含国内站点）都从节点出去，对外只剩一个 IP；B站、网盘、银行这类可能变慢或被限，随时可切回。',
      egressOff: '读不到代理内核的出网设置，先确认「智能代理」内核在运行。',
      egressVia: '当前经由 ',
      egressDirectWarn: '全局模式的内核选择器指着 DIRECT —— 实际没走代理。再点一下「全部走节点」重新应用。',
      nodesLabel: '代理节点',
      nodeAuto: '自动选速',
      nodeAutoHint: '按实测延迟自动挑最快的节点。',
      nodePinnedHint: '已固定在这个节点；走代理的请求都会用它。',
      nodeRefresh: '刷新订阅',
      nodeRefreshing: '正在刷新订阅…',
      nodeSubRefreshed: '订阅已刷新，可用节点：',
      nodePinnedDone: '已固定到该节点',
      nodeAutoDone: '已切回自动选速',
      nodeUntested: '未测速',
      nodesDown: '代理内核没在运行，读不到节点列表。',
      detectTitle: '外网检测',
      detectPlaceholder: 'example.com 或完整网址',
      detect: '检测',
      detecting: '检测中…',
      detectHint: '会同时试直连和智能代理，结果出来你再决定。',
      rowDirect: '直连',
      rowProxy: '智能代理',
      verdictProxy: '直连不通，走智能代理可以访问。',
      verdictBoth: '直连和智能代理都能访问。',
      verdictDirect: '只有直连能访问，走智能代理反而不行。',
      verdictNone: '两条路都不通：站点本身打不开，或要求人机验证。',
      alreadyCovered: '这个站点已经在代理范围里了。',
      addHost: '只让此站走代理',
      useAll: '全部走智能代理',
      keepDirect: '保持直连',
      addedHost: '已加入代理名单',
      coveredHosts: '额外代理名单',
      none: '暂无',
      bridgeTitle: '对话桥接',
      bridgeIdle: '空闲',
      bridgeBusy: '有任务在跑',
      bridgeParallel: '并行',
      bridgeOnline: '心跳',
      bridgeOffline: '渲染进程没响应',
      bridgeLast: '最近一次',
      bridgeNone: '还没有跑过任务。',
      bridgeRollover: '上一次触发了上下文续接，已自动切到新对话。',
      collabTitle: '协同启动',
      collabStart: '启动',
      collabRunning: '启动中…',
      collabDone: 'GPT 已回指导',
      collabFail: '启动失败',
      collabHint: '点「启动」把当前工作（分支、提交、未提交改动、待办）打包发给项目会话里的 GPT，它的指导意见显示在这里，并记到 docs/collab/ 里。',
      collabTarget: 'GPT 目标：粘贴项目或会话链接',
      collabTargetHint: '粘贴项目链接（/g/g-p-…/project）就发给该项目里的默认对话；粘贴 /c/… 链接就发给那个会话；留空则用插件配置里的会话。每个项目不一样就换一次。',
      collabStop: '强制关闭',
      collabCanceled: '已强制关闭：面板不再等这一轮（GPT 那边可能仍会把答案写完）。',
      collabCopyId: '复制会话 ID',
      collabCopied: '已复制',
      collabNewProject: '+ 项目',
      collabProjectName: '项目名（如 量化）',
      collabProjectRepo: '仓库绝对路径（留空 = 本插件仓库）',
      collabProjectChat: 'ChatGPT 会话链接或 ID（/c/… 或 g-p-…/c/…）',
      collabSave: '保存',
      collabDelete: '删除',
      collabCancel: '取消',
      collabUnbound: ' ·未绑定会话',
      collabInUse: '运行中',
      collabCloseRun: '关闭',
      collabTabNow: '当前页签会话：',
    };

    const en = {
      panel: 'ChatGPT',
      title: 'ChatGPT',
      subtitle: 'chatgpt.com',
      checking: 'Checking the local smart proxy…',
      needProxy: 'ChatGPT has to reach the local smart proxy first.',
      needProxyHint:
        'Enabling routes only OpenAI hosts (chatgpt.com, openai.com, …) through the local proxy on 127.0.0.1; every other site stays direct. Undo at any time with "Restore system proxy".',
      coreDown: 'The proxy kernel is not running, so ChatGPT will not load.',
      coreDownHint: 'Open Settings → Plugins → Smart proxy, refresh the subscription or start the kernel, then check again.',
      pacOn: 'Smart proxy connected',
      pacOff: 'Smart proxy not connected',
      coreUp: 'Proxy kernel running',
      coreDownPill: 'Proxy kernel down',
      exit: 'Exit node',
      autoMode: 'auto',
      pinnedMode: 'pinned',
      enableOpen: 'Connect proxy and open',
      openNow: 'Open ChatGPT',
      restoring: 'Restoring…',
      restore: 'Restore system proxy',
      recheck: 'Check again',
      enabling: 'Connecting…',
      openExternal: 'Open in system browser',
      failTitle: 'Could not open the DSH Browser tab.',
      failHint: 'Open a conversation on the left first, then click ChatGPT again. You can also use the system browser.',
      statusDown: 'Could not read the plugin proxy status.',
      retry: 'Retry',
      restored: 'System proxy setting restored',
      enabled: 'Smart proxy connected',
      loginHint:
        'Sign in with email + password. Google / Apple sign-in needs the built-in browser patch (see the install notes): with it the popup really opens and the session survives restarts; without it the popup is blocked and the session only lives as long as this DSH run.',
      routeHint: 'Nodes are managed by the Smart proxy plugin: Settings → Plugins.',
      scopeLabel: 'Proxy scope',
      scopeOpenai: 'This site only',
      scopeAll: 'Every site',
      scopeOpenaiHint: 'Only this site\'s hosts (plus the sign-in hosts it needs) take the proxy; everything else stays direct.',
      scopeAllHint: 'Every host goes to the proxy, which keeps Chinese sites direct on its own.',
      targetLabel: 'Open site',
      targetHint: 'Which site "Open" loads in the Browser tab; the "This site only" scope follows it as well.',
      targetDone: 'Opened site switched',
      target_chatgpt: 'ChatGPT',
      target_grok: 'Grok',
      target_x: 'X.com',
      target_gemini: 'Gemini',
      egressLabel: 'Egress range',
      egressRule: 'Split by domain',
      egressGlobal: 'Everything via node',
      egressRuleHint: 'Chinese sites stay direct, foreign ones use the node; Chinese sites still see your real IP.',
      egressGlobalHint: 'Every request, Chinese sites included, leaves through the node, so only one IP is seen; Bilibili, cloud drives and banks may slow down or block. Switch back anytime.',
      egressOff: 'The proxy kernel is not answering, so the egress setting cannot be read.',
      egressVia: 'currently via ',
      egressDirectWarn: 'The kernel selector is on DIRECT while the mode says global, so nothing is actually proxied. Press "Everything via node" again.',
      nodesLabel: 'Proxy node',
      nodeAuto: 'Auto (fastest)',
      nodeAutoHint: 'Picks the lowest-latency node from the last delay test.',
      nodePinnedHint: 'Pinned: every proxied request uses this node.',
      nodeRefresh: 'Refresh subscription',
      nodeRefreshing: 'Refreshing subscription…',
      nodeSubRefreshed: 'Subscription refreshed, nodes available: ',
      nodePinnedDone: 'Pinned to this node',
      nodeAutoDone: 'Back to automatic selection',
      nodeUntested: 'untested',
      nodesDown: 'The proxy kernel is not running, so there is no node list.',
      detectTitle: 'Reachability check',
      detectPlaceholder: 'example.com or a full URL',
      detect: 'Check',
      detecting: 'Checking…',
      detectHint: 'Tests the direct route and the proxy at the same time, then you decide.',
      rowDirect: 'Direct',
      rowProxy: 'Proxy',
      verdictProxy: 'Direct fails; the proxy works.',
      verdictBoth: 'Both the direct route and the proxy work.',
      verdictDirect: 'Only the direct route works; the proxy fails.',
      verdictNone: 'Neither route works: the site is down or wants a human check.',
      alreadyCovered: 'This host is already inside the proxy scope.',
      addHost: 'Proxy this host only',
      useAll: 'Proxy everything',
      keepDirect: 'Keep direct',
      addedHost: 'Added to the proxy list',
      coveredHosts: 'Extra proxy hosts',
      none: 'none',
      bridgeTitle: 'Chat bridge',
      bridgeIdle: 'idle',
      bridgeBusy: 'running a job',
      bridgeParallel: 'parallel',
      bridgeOnline: 'heartbeat',
      bridgeOffline: 'renderer silent',
      bridgeLast: 'last job',
      bridgeNone: 'No jobs yet.',
      bridgeRollover: 'The last job hit the context limit and rolled into a new chat.',
      collabTitle: 'Start a round',
      collabStart: 'Start',
      collabRunning: 'Starting…',
      collabDone: 'Guidance received',
      collabFail: 'Start failed',
      collabHint: 'Start packages the current work (branch, commits, uncommitted changes, next task) and sends it to GPT in the project chat. Its guidance appears here and is saved under docs/collab/.',
      collabTarget: 'GPT target: paste a project or chat link',
      collabTargetHint: 'A project link (/g/g-p-…/project) goes to that project\'s default chat; a /c/… link goes to that chat; empty uses the chat from the plugin config.',
      collabStop: 'Force close',
      collabCanceled: 'Force-closed: this round is no longer waited on (GPT may still finish the answer).',
      collabCopyId: 'Copy chat ID',
      collabCopied: 'Copied',
      collabNewProject: '+ Project',
      collabProjectName: 'Project name (e.g. quant)',
      collabProjectRepo: 'Repo absolute path (empty = this plugin repo)',
      collabProjectChat: 'ChatGPT link or ID (/c/… or g-p-…/c/…)',
      collabSave: 'Save',
      collabDelete: 'Delete',
      collabCancel: 'Cancel',
      collabUnbound: ' · no chat bound',
      collabInUse: 'running',
      collabCloseRun: 'Close',
      collabTabNow: 'Current tab chat: ', 
    };

    const ink = 'var(--dsw-alias-text-primary, #1f2328)';
    const dim = 'var(--dsw-alias-text-secondary, #6b7280)';
    const line = 'var(--dsw-alias-border-subtle, rgba(0,0,0,0.12))';
    const raised = 'var(--dsw-alias-surface-raised, #fff)';
    const sunken = 'var(--dsw-alias-surface-sunken, rgba(0,0,0,0.035))';
    const accent = 'var(--dsw-alias-brand-primary, #3b6ef5)';
    const good = 'var(--dsw-alias-status-success, #1a7f37)';
    const warn = 'var(--dsw-alias-status-warning, #b8860b)';
    const bad = 'var(--dsw-alias-status-danger, #cf222e)';

    function pill(text, color) {
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '2px 9px',
            borderRadius: 999,
            fontSize: 12,
            color,
            border: '1px solid currentColor',
            background: 'color-mix(in srgb, currentColor 12%, transparent)',
            whiteSpace: 'nowrap',
          },
        },
        text,
      );
    }

    function button(label, onClick, options) {
      const { disabled = false, primary = false, title } = options || {};
      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled,
          title,
          style: {
            padding: primary ? '7px 15px' : '5px 12px',
            fontSize: primary ? 13 : 12.5,
            fontWeight: primary ? 600 : 400,
            borderRadius: 8,
            cursor: disabled ? 'default' : 'pointer',
            color: primary ? raised : ink,
            background: primary ? accent : raised,
            border: '1px solid ' + (primary ? accent : line),
            opacity: disabled ? 0.55 : 1,
          },
        },
        label,
      );
    }

    /** A selectable chip, used for the two proxy scopes. */
    function chip(label, active, onClick, disabled) {
      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled,
          style: {
            padding: '4px 12px',
            fontSize: 12.5,
            borderRadius: 999,
            cursor: disabled ? 'default' : 'pointer',
            color: active ? raised : ink,
            background: active ? accent : raised,
            border: '1px solid ' + (active ? accent : line),
            opacity: disabled ? 0.55 : 1,
          },
        },
        label,
      );
    }

    /** The ChatGPT-ish knot mark, drawn as one continuous stroke. */
    function PanelIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block', color: 'inherit' },
        },
        h('path', { d: 'M12 3.2a8.8 8.8 0 1 1-4.4 16.6' }),
        h('path', { d: 'M12 3.2a8.8 8.8 0 1 0 4.4 16.6' }),
        h('path', { d: 'M7.6 19.8 4.2 21l1.1-3.6' }),
        h('path', { d: 'M9.4 9.6h5.2M12 9.6V15' }),
      );
    }

    /** Read a client service defensively; a missing one must not throw. */
    function service(ctx, name) {
      try {
        return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
      } catch (error) {
        return undefined;
      }
    }

    async function readJson(url, timeoutMs) {
      const signal = timeoutMs && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
      const response = await fetch(url, { headers: { accept: 'application/json' }, signal });
      return response.json();
    }

    /**
     * The Browser tab this plugin opened, so a second click reveals it instead of
     * stacking another multi-instance Browser tab.
     */
    let chatgptTabId = null;

    /**
     * The first time the card finds the proxy already connected it hands the site to
     * the Browser tab and gets out of the way. Later visits keep the card on screen,
     * because that is where the scope switch and the reachability check live.
     */
    let autoOpenedOnce = false;

    /**
     * The ChatGPT entry's main panel. It has no page of its own: it makes sure the
     * loopback PAC is what Windows hands Chromium, then hands chatgpt.com to DSH's
     * Browser tab (a leased Electron webview, so no iframe restrictions) and gets
     * out of the way.
     */
    function createChatgptPanel(ctx, fallbackTranslate) {
      return function ChatgptPanel(props) {
        const translate = typeof props.t === 'function' ? props.t : fallbackTranslate;
        const t = (key) => {
          const text = translate(key);
          return typeof text === 'string' && text !== '' ? text : key;
        };

        const [status, setStatus] = React.useState(null);
        const [proxy, setProxy] = React.useState(null);
        const [fail, setFail] = React.useState('');
        const [error, setError] = React.useState('');
        const [busy, setBusy] = React.useState('');
        const [notice, setNotice] = React.useState('');
        const [handedOff, setHandedOff] = React.useState(false);
        const [target, setTarget] = React.useState('');
        const [probe, setProbe] = React.useState(null);
        const [probing, setProbing] = React.useState(false);
        const [bridge, setBridge] = React.useState(null);
        /** 启动 button: idle | running | done | error, plus GPT's guidance. */
        const [collab, setCollab] = React.useState({ state: 'idle', reply: '', error: '', at: '' });
        /** 启动 handoff UI state: target/token/job are separate from the bridge driver's own variables. */
        const [collabTarget, setCollabTarget] = React.useState(() => {
          try {
            return window.localStorage.getItem(TARGET_KEY) || '';
          } catch (cause) {
            return '';
          }
        });
        /** Bumped by 强制关闭 so an in-flight round stops talking to the page. */
        const collabToken = React.useRef(0);
        const collabJobId = React.useRef('');
        /** R9: projects — each is one repo + one dedicated ChatGPT conversation. */
        const [projects, setProjects] = React.useState([]);
        const [activeProject, setActiveProject] = React.useState('');
        /** null = form closed; otherwise the draft being edited (id '' means new). */
        const [projectForm, setProjectForm] = React.useState(null);
        const [copied, setCopied] = React.useState('');
        const saveTarget = React.useCallback((value) => {
          setCollabTarget(value);
          try {
            window.localStorage.setItem(TARGET_KEY, value);
          } catch (cause) {
            /* a locked-down renderer just loses the memory */
          }
        }, []);

        const load = React.useCallback(async () => {
          try {
            const next = await readJson(STATUS, 8000);
            if (next && next.ok === false) {
              setError(String(next.error || 'status unavailable'));
              setStatus(null);
              return;
            }
            setError('');
            setStatus(next);
          } catch (cause) {
            setError(String((cause && cause.message) || cause));
            setStatus(null);
          }
          try {
            setProxy(await readJson(PROXY_STATUS, 4000));
          } catch (cause) {
            setProxy(null);
          }
          try {
            setBridge(await readJson(BRIDGE_STATE, 4000));
          } catch (cause) {
            setBridge(null);
          }
          try {
            const latest = await readJson(COLLAB + '?action=latest', 6000);
            if (latest && latest.ok === true && typeof latest.reply === 'string' && latest.reply !== '') {
              setCollab({ state: 'done', reply: latest.reply, error: '', at: String(latest.at || '') });
            }
          } catch (cause) {
            /* no previous round is not an error */
          }
          try {
            const store = await readJson(PROJECTS, 6000);
            const list = store && store.ok === true && Array.isArray(store.projects) ? store.projects : [];
            setProjects(list);
            setActiveProject((current) => (list.some((item) => item.id === current) ? current : list[0] ? list[0].id : ''));
          } catch (cause) {
            /* an empty project list is fine: 启动 still works on the single configured conversation */
          }
        }, []);

        React.useEffect(() => {
          void load();
        }, [load]);

        /** Cheap heartbeat for the running-sessions strip (5s, independent of the full reload). */
        const refreshBridge = React.useCallback(async () => {
          try {
            setBridge(await readJson(BRIDGE_STATE, 4000));
          } catch (cause) {
            /* keep the last snapshot */
          }
        }, []);

        React.useEffect(() => {
          const id = window.setInterval(() => void refreshBridge(), 5000);
          return () => window.clearInterval(id);
        }, [refreshBridge]);

        /**
         * 启动: package the working tree, hand it to the project chat, wait for
         * GPT's guidance, then record the exchange under docs/collab/.
         */
        const startCollab = React.useCallback(async () => {
          if (collab.state === 'running') return;
          const token = collabToken.current + 1;
          collabToken.current = token;
          collabJobId.current = '';
          setCollab({ state: 'running', reply: '', error: '', at: '' });
          try {
            const project = projects.find((item) => item.id === activeProject) || null;
            const brief = await readJson(COLLAB + '?action=brief' + (project ? '&project=' + encodeURIComponent(project.id) : ''), 20000);
            if (!brief || brief.ok !== true) throw new Error((brief && brief.error) || '交接包生成失败');
            const pasted = String(collabTarget || '').trim();
            const chatMatch = /chatgpt\.com\/c\/([0-9a-zA-Z_-]{8,})/.exec(pasted);
            const requestId = 'collab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
            // "[[force]]" lets 启动 overwrite whatever draft a previous failed attempt
            // left in the composer instead of dying with DRAFT_PRESENT.
            const payload = { requestId, text: '[[force]]\n' + brief.text, timeoutMs: 300000, clientId: CLIENT_ID };
            if (project && project.id) payload.projectId = project.id;
            // A project owns its conversation: nothing else may redirect 启动 away from it.
            if (project && project.conversationId) payload.conversationId = project.conversationId;
            else if (chatMatch) payload.conversationId = chatMatch[1];
            else if (/^https:\/\/chatgpt\.com\//.test(pasted)) payload.url = pasted;
            else if (brief.conversationId) payload.conversationId = brief.conversationId;
            const asked = await fetch(BRIDGE_ASK, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }).then((response) => response.json());
            if (!asked || asked.ok !== true) throw new Error((asked && asked.error) || '桥接没有受理这次请求');
            const jobId = String(asked.id || asked.jobId || '');
            collabJobId.current = jobId;
            const deadline = Date.now() + COLLAB_TIMEOUT_MS;
            while (Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 2000));
              if (collabToken.current !== token) return;
              const record = await readJson(BRIDGE_JOBS + '?id=' + encodeURIComponent(jobId), 8000);
              if (collabToken.current !== token) return;
              if (!record || record.ok !== true) continue;
              if (record.state === 'canceled') throw new Error(t('collabCanceled'));
              if (record.state === 'failed') throw new Error(String(record.error || 'GPT 任务失败'));
              if (record.state !== 'done') continue;
              const reply = String(record.reply || '').trim();
              if (reply === '') throw new Error('GPT 返回了空内容');
              setCollab({ state: 'done', reply, error: '', at: new Date().toISOString() });
              try {
                await fetch(COLLAB, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    requestId,
                    conversationId: record.conversationId || brief.conversationId || '',
                    brief: brief.text,
                    reply,
                  }),
                });
              } catch (cause) {
                /* the guidance is already on screen; recording is best-effort */
              }
              return;
            }
            throw new Error('等待 GPT 指导超时（8 分钟）');
          } catch (cause) {
            if (collabToken.current !== token) return;
            setCollab({ state: 'error', reply: '', error: String((cause && cause.message) || cause), at: '' });
          } finally {
            if (collabToken.current === token) collabJobId.current = '';
          }
        }, [collab.state, collabTarget, projects, activeProject, t]);

        /** R9: persist the project list after a create/edit/delete. */
        const refreshProjects = React.useCallback(async (preferId) => {
          try {
            const store = await readJson(PROJECTS, 6000);
            const list = store && store.ok === true && Array.isArray(store.projects) ? store.projects : [];
            setProjects(list);
            setActiveProject((current) => {
              if (preferId && list.some((item) => item.id === preferId)) return preferId;
              if (list.some((item) => item.id === current)) return current;
              return list[0] ? list[0].id : '';
            });
          } catch (cause) {
            /* keep the last known list */
          }
        }, []);

        const saveProject = React.useCallback(async () => {
          if (!projectForm) return;
          const draft = projectForm;
          try {
            const saved = await fetch(PROJECTS, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(draft),
            }).then((response) => response.json());
            if (!saved || saved.ok !== true) throw new Error((saved && saved.error) || '保存失败');
            setProjectForm(null);
            await refreshProjects(saved.project ? saved.project.id : '');
          } catch (cause) {
            setFail(String((cause && cause.message) || cause));
          }
        }, [projectForm, refreshProjects]);

        const removeProject = React.useCallback(async (id) => {
          try {
            await fetch(PROJECTS + '?id=' + encodeURIComponent(id), { method: 'DELETE' }).then((response) => response.json());
            await refreshProjects('');
            setProjectForm(null);
          } catch (cause) {
            setFail(String((cause && cause.message) || cause));
          }
        }, [refreshProjects]);

        /** Copy the project's ChatGPT conversation id, so another chat can continue from it. */
        const copyConversationId = React.useCallback(async () => {
          const project = projects.find((item) => item.id === activeProject);
          const value = String((project && project.conversationId) || '').trim();
          if (value === '') {
            setFail('这个项目还没绑定会话：粘贴链接后点保存');
            return;
          }
          try {
            await window.navigator.clipboard.writeText(value);
            setCopied(value);
            window.setTimeout(() => setCopied(''), 1600);
          } catch (cause) {
            setFail(String((cause && cause.message) || cause));
          }
        }, [projects, activeProject]);


        /**
         * 强制关闭: stop waiting for this round immediately, and tell the bridge to
         * drop the job so a queued one is never typed into the page afterwards.
         */
        const stopCollab = React.useCallback(() => {
          collabToken.current += 1;
          const jobId = collabJobId.current;
          collabJobId.current = '';
          setCollab({ state: 'idle', reply: '', error: '', at: '' });
          if (jobId !== '') {
            fetch(BRIDGE_CANCEL + '?id=' + encodeURIComponent(jobId), { method: 'GET' }).catch(() => {});
          }
        }, []);

        /** R9: close one running turn from the session strip (cancel + refresh). */
        const cancelRun = React.useCallback(async (jobId) => {
          try {
            await fetch(BRIDGE_CANCEL + '?id=' + encodeURIComponent(jobId), { method: 'GET' }).then((response) => response.json());
            if (collabJobId.current === jobId) {
              collabToken.current += 1;
              collabJobId.current = '';
              setCollab({ state: 'idle', reply: '', error: '', at: '' });
            }
            await refreshBridge();
          } catch (cause) {
            setFail(String((cause && cause.message) || cause));
          }
        }, [refreshBridge]);

        const openBrowserTab = React.useCallback((site) => {
          const layout = service(ctx, 'layout');
          const sidebar = service(ctx, 'sidebarRight');
          if (layout === undefined || typeof layout.selectPanel !== 'function') {
            setFail('the layout service is unavailable');
            return false;
          }
          if (sidebar === undefined || typeof sidebar.openTab !== 'function') {
            setFail('the right-sidebar browser is unavailable');
            return false;
          }
          try {
            // The Browser tab needs an on-screen Session, and a global panel hides
            // it; return to the conversation before opening the tab.
            layout.selectPanel(null);
          } catch (cause) {
            setFail('cannot return to the conversation: ' + ((cause && cause.message) || String(cause)));
            return false;
          }

          const snapshotTabs = () => {
            try {
              return typeof sidebar.openTabs?.getSnapshot === 'function' ? sidebar.openTabs.getSnapshot() : [];
            } catch (cause) {
              return [];
            }
          };
          const snapshotSession = () => {
            try {
              return typeof sidebar.mounted?.getSnapshot === 'function' ? sidebar.mounted.getSnapshot() : undefined;
            } catch (cause) {
              return undefined;
            }
          };

          const existing = chatgptTabId === null ? undefined : snapshotTabs().find((tab) => tab.tabId === chatgptTabId);
          if (existing !== undefined && existing.sessionId === snapshotSession()) {
            try {
              if (typeof sidebar.isExpanded === 'function' && !sidebar.isExpanded()) sidebar.toggleExpanded();
              sidebar.focus(chatgptTabId);
              setHandedOff(true);
              return true;
            } catch (cause) {
              /* fall through and open a fresh browser tab */
            }
          }
          chatgptTabId = null;

          let attempts = 0;
          const open = () => {
            attempts += 1;
            const before = new Set(snapshotTabs().map((tab) => tab.tabId));
            try {
              sidebar.openTab('browser', { params: { url: site } });
            } catch (cause) {
              if (attempts < ATTACH_ATTEMPTS) {
                window.setTimeout(open, ATTACH_RETRY_MS);
                return;
              }
              setFail('the Browser tab did not attach: ' + ((cause && cause.message) || String(cause)));
              return;
            }
            const remember = () => {
              const created = snapshotTabs().find((tab) => tab.kind === 'browser' && !before.has(tab.tabId));
              if (created !== undefined) chatgptTabId = created.tabId;
            };
            remember();
            window.setTimeout(remember, 0);
            setHandedOff(true);
          };
          open();
          return true;
        }, [ctx]);

        const ready = status !== null && status.pac?.enabled === true && status.proxy?.running === true;

        // The first visit that finds the proxy already connected hands the site over;
        // after that the card stays, because it owns the scope switch and the check.
        React.useEffect(() => {
          if (!ready || handedOff || autoOpenedOnce || fail !== '') return;
          autoOpenedOnce = true;
          openBrowserTab(status.site);
        }, [ready, handedOff, fail, openBrowserTab, status]);

        const act = async (label, params, success) => {
          setBusy(label);
          setError('');
          setNotice('');
          try {
            const next = await readJson(STATUS + (params ? '?' + new URLSearchParams(params).toString() : ''), 30000);
            if (next && next.ok === false) {
              setError(String(next.error || 'operation failed'));
              return false;
            }
            setStatus(next);
            if (success) setNotice(success(next));
            return true;
          } catch (cause) {
            setError(String((cause && cause.message) || cause));
            return false;
          } finally {
            setBusy('');
          }
        };

        const enableAndOpen = async () => {
          const ok = await act('enable', { action: 'enable' }, () => t('enabled'));
          if (!ok) return;
          // Chromium notices the registry change on its own; a fresh tab picks up
          // the new PAC anyway, so do not block the hand-off on a timer.
          try {
            const next = await readJson(STATUS, 8000);
            if (next && next.ok !== false) {
              setStatus(next);
              if (next.pac?.enabled === true) openBrowserTab(next.site);
            }
          } catch (cause) {
            /* the card keeps the enable result and the retry button */
          }
        };

        const restore = () => act('disable', { action: 'disable' }, () => t('restored'));
        const recheck = () => act('recheck', { action: 'snapshot' });

        /** Ask the host to test the direct route and the proxy for one address. */
        const runProbe = async () => {
          const input = target.trim() === '' ? status.site : target.trim();
          setProbing(true);
          setError('');
          setNotice('');
          setProbe(null);
          try {
            const next = await readJson(STATUS + '?action=probe&url=' + encodeURIComponent(input), 45000);
            if (next && next.ok === false) {
              setError(String(next.error || 'probe failed'));
              return;
            }
            setProbe(next.probe || null);
            setStatus(next);
          } catch (cause) {
            setError(String((cause && cause.message) || cause));
          } finally {
            setProbing(false);
          }
        };

        /** Choose which site the sidebar entry opens. */
        const switchTarget = (value) =>
          act('target', { action: 'target', value }, () => t('targetDone') + ' · ' + t('target_' + value));

        const switchScope = (mode) =>
          act('scope', { action: 'scope', mode }, () => (mode === 'all' ? t('scopeAll') : t('scopeOpenai')));

        /** rule = split by domain (Chinese sites direct); global = every bit through the node. */
        const switchEgress = (mode) =>
          act('egress', { action: 'egress', mode }, () => (mode === 'global' ? t('egressGlobal') : t('egressRule')));

        /** Talk to the proxy plugin's own route: it owns the kernel, we only borrow it. */
        const proxyCall = async (params) => {
          const next = await readJson(PROXY_STATUS + '?' + new URLSearchParams(params).toString(), 45000);
          if (next && next.ok === false) throw new Error(String(next.error || 'proxy operation failed'));
          return next;
        };

        const busyRun = async (label, run) => {
          setBusy(label);
          setError('');
          setNotice('');
          try {
            await run();
          } catch (cause) {
            setError(String((cause && cause.message) || cause));
          } finally {
            setBusy('');
          }
        };

        /** 'auto' lets the plugin race the nodes; a name pins exactly one. */
        const pickNode = (name) =>
          busyRun('node', async () => {
            await proxyCall({ action: 'select', node: name });
            await load();
            setNotice(name === 'auto' ? t('nodeAutoDone') : t('nodePinnedDone'));
          });

        const refreshSub = () =>
          busyRun('sub', async () => {
            const result = await proxyCall({ action: 'refresh' });
            await load();
            setNotice(t('nodeSubRefreshed') + String(result.nodeCount ?? ''));
          });

        const addProbedHost = async () => {
          if (!probe || !probe.host) return;
          await act('add', { action: 'add', domain: probe.host }, () => t('addedHost'));
        };

        // Nothing to hand over and nothing to show yet is not a failure; a status
        // read that errored out is, and must not leave a blank panel behind.
        const blocked = fail !== '' ? fail : status === null && error !== '' ? error : '';

        if (blocked !== '') {
          return h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 24, color: ink } },
            h(
              'div',
              {
                style: {
                  width: 'min(440px, 100%)',
                  padding: '22px 24px',
                  borderRadius: 16,
                  border: '1px solid ' + line,
                  background: raised,
                  boxShadow: '0 10px 30px rgba(0,0,0,.08)',
                },
              },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 } },
                h('span', { style: { display: 'flex', width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 10, background: sunken, color: accent } },
                  h(PanelIcon, { size: 22 })),
                h('div', null,
                  h('div', { style: { fontSize: 16, fontWeight: 600, lineHeight: '22px' } }, t('title')),
                  h('div', { style: { fontSize: 12, color: dim } }, t('subtitle')))),
              h('p', { style: { margin: '14px 0 0', fontSize: 13, lineHeight: '20px' } }, fail !== '' ? t('failTitle') : t('statusDown')),
              h('p', { style: { margin: '8px 0 0', fontSize: 12, lineHeight: '18px', color: dim } }, t('failHint')),
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: bad, wordBreak: 'break-word' } }, blocked),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 } },
                button(t('retry'), () => { setFail(''); void load(); }, { primary: true }),
                h('a', {
                  href: (status && status.site) || 'https://chatgpt.com/',
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  style: { padding: '5px 12px', fontSize: 12.5, borderRadius: 8, border: '1px solid ' + line, color: ink, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', background: raised },
                }, t('openExternal'))),
            ),
          );
        }

        // Still loading: nothing to paint yet.
        if (status === null) return null;

        const proxyState = proxy && proxy.ok !== false ? proxy : null;
        const pacEnabled = status.pac?.enabled === true;
        const coreRunning = status.proxy?.running === true;
        const exitNode = proxyState && proxyState.current ? proxyState.current : '';
        const proxyNodes = proxyState && Array.isArray(proxyState.nodes) ? proxyState.nodes : [];
        const pickedNode = proxyState && proxyState.mode === 'pinned' && exitNode ? exitNode : 'auto';
        const message = pacEnabled ? (coreRunning ? '' : t('coreDown')) : t('needProxy');
        const hint = pacEnabled ? (coreRunning ? '' : t('coreDownHint')) : t('needProxyHint');

        return h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', minHeight: 0, overflow: 'auto', padding: 24, color: ink } },
          h(
            'div',
            {
              style: {
                width: 'min(480px, 100%)',
                padding: '22px 24px',
                borderRadius: 16,
                border: '1px solid ' + line,
                background: raised,
                boxShadow: '0 10px 30px rgba(0,0,0,.08)',
              },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 } },
              h('span', { style: { display: 'flex', width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 10, background: sunken, color: accent } },
                h(PanelIcon, { size: 22 })),
              h('div', null,
                h('div', { style: { fontSize: 16, fontWeight: 600, lineHeight: '22px' } }, t('title')),
                h('div', { style: { fontSize: 12, color: dim } }, t('subtitle')))),

            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              pill(pacEnabled ? t('pacOn') : t('pacOff'), pacEnabled ? good : dim),
              pill(coreRunning ? t('coreUp') : t('coreDownPill'), coreRunning ? good : bad),
              proxyState && proxyState.port ? h('span', { style: { fontSize: 12, color: dim } }, '127.0.0.1:' + proxyState.port) : null),

            exitNode
              ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12, fontSize: 13 } },
                  h('span', { style: { color: dim } }, t('exit') + '：'),
                  h('strong', null, exitNode),
                  pill(proxyState && proxyState.mode === 'pinned' ? t('pinnedMode') : t('autoMode'), accent))
              : null,

            message
              ? h('p', { style: { margin: '14px 0 0', fontSize: 13, lineHeight: '20px' } }, message)
              : null,
            hint
              ? h('p', { style: { margin: '6px 0 0', fontSize: 12, lineHeight: '18px', color: dim } }, hint)
              : null,

            error
              ? h('p', { role: 'alert', style: { margin: '12px 0 0', fontSize: 12.5, lineHeight: '18px', color: bad, wordBreak: 'break-word' } }, error)
              : notice
                ? h('p', { role: 'status', style: { margin: '12px 0 0', fontSize: 12.5, lineHeight: '18px', color: warn } }, notice)
                : null,

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { fontSize: 12, color: dim, marginBottom: 8 } }, t('targetLabel')),
              Array.isArray(status.targets) && status.targets.length > 0
                ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                    ...status.targets.map((item) =>
                      chip(t('target_' + item.id), (status.target || 'chatgpt') === item.id, () => switchTarget(item.id), busy !== '')))
                : null,
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                t('targetHint'))),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { fontSize: 12, color: dim, marginBottom: 8 } }, t('scopeLabel')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                chip(t('scopeOpenai'), status.scope !== 'all', () => switchScope('openai'), busy !== ''),
                chip(t('scopeAll'), status.scope === 'all', () => switchScope('all'), busy !== '')),
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                status.scope === 'all' ? t('scopeAllHint') : t('scopeOpenaiHint')),
              status.hosts !== undefined && status.hosts.length > 0
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                    t('coveredHosts') + '：' + status.hosts.join('、'))
                : null),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { fontSize: 12, color: dim, marginBottom: 8 } }, t('egressLabel')),
              status.egress !== undefined && status.egress.available === true
                ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                    chip(t('egressRule'), status.egress.mode !== 'global', () => switchEgress('rule'), busy !== ''),
                    chip(t('egressGlobal'), status.egress.mode === 'global', () => switchEgress('global'), busy !== ''))
                : null,
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                status.egress === undefined || status.egress.available !== true
                  ? t('egressOff')
                  : status.egress.mode === 'global'
                    ? t('egressGlobalHint') +
                      (status.egress.viaNode !== undefined && status.egress.viaNode !== ''
                        ? '（' + t('egressVia') + status.egress.viaNode + '）'
                        : '')
                    : t('egressRuleHint')),
              status.egress !== undefined && status.egress.available === true && status.egress.mode === 'global' &&
              (status.egress.via === undefined || status.egress.via === '' || status.egress.via === 'DIRECT' || status.egress.via === 'REJECT')
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11.5, lineHeight: '17px', color: warn } }, t('egressDirectWarn'))
                : null),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { fontSize: 12, color: dim, marginBottom: 8 } }, t('nodesLabel')),
              proxyNodes.length === 0
                ? h('p', { style: { margin: 0, fontSize: 11.5, lineHeight: '17px', color: dim } }, t('nodesDown'))
                : h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                    h('select', {
                      value: pickedNode,
                      onChange: (event) => void pickNode(event.target.value),
                      disabled: busy !== '' || !coreRunning,
                      style: {
                        flex: '1 1 220px',
                        minWidth: 180,
                        padding: '6px 10px',
                        fontSize: 12.5,
                        borderRadius: 8,
                        border: '1px solid ' + line,
                        background: raised,
                        color: ink,
                        outline: 'none',
                      },
                    },
                      h('option', { value: 'auto' }, t('nodeAuto')),
                      proxyNodes.map((node) =>
                        h('option', { key: node.name, value: node.name },
                          node.delay > 0 ? node.name + ' · ' + node.delay + 'ms' : node.name + ' · ' + t('nodeUntested')))),
                    button(busy === 'sub' ? t('nodeRefreshing') : t('nodeRefresh'), refreshSub, { disabled: busy !== '' })),
              proxyNodes.length > 0
                ? h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                    proxyState.mode === 'pinned' ? t('nodePinnedHint') : t('nodeAutoHint'))
                : null),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { fontSize: 12, color: dim, marginBottom: 8 } }, t('detectTitle')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('input', {
                  type: 'text',
                  value: target,
                  placeholder: t('detectPlaceholder'),
                  onChange: (event) => setTarget(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') void runProbe();
                  },
                  style: {
                    flex: '1 1 200px',
                    minWidth: 150,
                    padding: '6px 10px',
                    fontSize: 12.5,
                    borderRadius: 8,
                    border: '1px solid ' + line,
                    background: raised,
                    color: ink,
                    outline: 'none',
                  },
                }),
                button(probing ? t('detecting') : t('detect'), runProbe, { disabled: probing || busy !== '' })),
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } }, t('detectHint')),
              probe
                ? h('div', { style: { marginTop: 10, padding: '10px 12px', borderRadius: 10, background: sunken } },
                    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                      probe.host ? h('span', { style: { fontSize: 12, color: dim } }, probe.host) : null,
                      pill(t('rowDirect') + ' ' + (probe.direct?.status || '000'), probe.direct?.ok === true ? good : bad),
                      pill(t('rowProxy') + ' ' + (probe.proxy?.status || '000'), probe.proxy?.ok === true ? good : bad)),
                    h('p', { style: { margin: '8px 0 0', fontSize: 12.5, lineHeight: '19px' } },
                      probe.verdict === 'proxy'
                        ? t('verdictProxy')
                        : probe.verdict === 'both'
                          ? t('verdictBoth')
                          : probe.verdict === 'direct'
                            ? t('verdictDirect')
                            : t('verdictNone')),
                    probe.covered === true
                      ? h('p', { style: { margin: '6px 0 0', fontSize: 11.5, color: good } }, t('alreadyCovered'))
                      : null,
                    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
                      probe.covered === true ? null : button(t('addHost'), addProbedHost, { disabled: busy !== '' }),
                      status.scope === 'all' ? null : button(t('useAll'), () => switchScope('all'), { disabled: busy !== '' }),
                      button(t('keepDirect'), () => setProbe(null), { disabled: busy !== '' })))
                : null),

            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 } },
              pacEnabled
                ? button(busy === 'enable' ? t('enabling') : t('openNow'), () => openBrowserTab(status.site), { primary: true, disabled: busy !== '' })
                : button(busy === 'enable' ? t('enabling') : t('enableOpen'), enableAndOpen, { primary: true, disabled: busy !== '' }),
              pacEnabled
                ? button(busy === 'disable' ? t('restoring') : t('restore'), restore, { disabled: busy !== '' })
                : null,
              button(t('recheck'), recheck, { disabled: busy !== '' }),
              h('a', {
                href: status.site,
                target: '_blank',
                rel: 'noopener noreferrer',
                style: { padding: '5px 12px', fontSize: 12.5, borderRadius: 8, border: '1px solid ' + line, color: ink, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', background: raised },
              }, t('openExternal'))),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, t('bridgeTitle')),
                bridge && bridge.active > 0 ? pill(t('bridgeBusy'), warn) : pill(t('bridgeIdle'), good),
                bridge && bridge.client && bridge.client.lastSeenAt
                  ? pill(t('bridgeOnline') + ' ' + secondsAgo(bridge.client.lastSeenAt) + 's', dim)
                  : pill(t('bridgeOffline'), bad),
                typeof bridge?.active === 'number'
                  ? pill(t('bridgeParallel') + ' ' + bridge.active + '/' + (bridge.maxInflight ?? '?'), dim)
                  : null),
              bridge && bridge.lastJob
                ? h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } },
                    t('bridgeLast') + ' ' + (bridge.lastJob.error || bridge.lastJob.head || '') )
                : h('p', { style: { margin: '8px 0 0', fontSize: 11.5, color: dim } }, t('bridgeNone')),
              bridge && bridge.rollover
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11.5, color: warn } }, t('bridgeRollover'))
                : null),

            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid ' + line } },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, t('collabTitle')),
                collab.state === 'running' ? pill(t('collabRunning'), warn) : null,
                collab.state === 'done' ? pill(t('collabDone'), good) : null,
                collab.state === 'error' ? pill(t('collabFail'), bad) : null,
                h('span', { style: { flex: '1 1 0' } }),
                collab.state === 'running' ? button(t('collabStop'), stopCollab, {}) : null,
                button(t('collabCopyId'), copyConversationId, {}),
                button(collab.state === 'running' ? t('collabRunning') : t('collabStart'), startCollab, {
                  primary: true,
                  disabled: collab.state === 'running' || busy !== '',
                })),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 } },
                projects.map((project) => {
                  const active = project.id === activeProject;
                  return h('button', {
                    key: project.id,
                    onClick: () => {
                      if (project.id === activeProject) setProjectForm({ ...project });
                      else setActiveProject(project.id);
                    },
                    title: project.repo || '',
                    style: {
                      padding: '4px 10px',
                      fontSize: 12,
                      borderRadius: 999,
                      border: '1px solid ' + (active ? accent : line),
                      background: active ? accent : raised,
                      color: active ? '#fff' : ink,
                      cursor: 'pointer',
                    },
                  }, project.name + (project.conversationId ? '' : t('collabUnbound')));
                }),
                h('button', {
                  onClick: () => setProjectForm({ id: '', name: '', repo: '', conversationId: '' }),
                  title: t('collabNewProject'),
                  style: {
                    padding: '4px 10px',
                    fontSize: 12,
                    borderRadius: 999,
                    border: '1px dashed ' + line,
                    background: 'transparent',
                    color: dim,
                    cursor: 'pointer',
                  },
                }, t('collabNewProject'))),
              bridge && Array.isArray(bridge.inFlight) && bridge.inFlight.length > 0
                ? h('div', { style: { marginTop: 8, display: 'grid', gap: 4 } },
                    bridge.inFlight.map((job) => {
                      const owner = projects.find((item) => (job.projectId && item.id === job.projectId) || (job.conversationId && item.conversationId === job.conversationId));
                      const label = owner ? owner.name : job.conversationId ? '会话 ' + String(job.conversationId).slice(0, 8) : '未绑定会话';
                      return h('div', { key: job.id, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
                        h('span', { style: { color: good, fontSize: 10 } }, '●'),
                        h('span', { style: { flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: ink } },
                          label + ' · ' + secondsAgo(job.claimedAt) + 's'),
                        button(t('collabCloseRun'), () => cancelRun(job.id), {}));
                    }))
                : null,
              bridge && bridge.client && bridge.client.conversationId
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11, color: dim } }, t('collabTabNow') + String(bridge.client.conversationId).slice(0, 8))
                : null,
              copied !== ''
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11.5, color: good } }, t('collabCopied') + '：' + copied)
                : null,
              projectForm
                ? h('div', { style: { marginTop: 8, padding: 10, border: '1px solid ' + line, borderRadius: 10, background: sunken, display: 'grid', gap: 6 } },
                    ['name', 'repo', 'conversationId'].map((field) =>
                      h('input', {
                        key: field,
                        value: projectForm[field],
                        placeholder: t(field === 'name' ? 'collabProjectName' : field === 'repo' ? 'collabProjectRepo' : 'collabProjectChat'),
                        spellCheck: false,
                        onChange: (event) => setProjectForm({ ...projectForm, [field]: event.target.value }),
                        style: {
                          padding: '6px 9px',
                          fontSize: 12,
                          borderRadius: 8,
                          border: '1px solid ' + line,
                          background: raised,
                          color: ink,
                        },
                      })),
                    h('div', { style: { display: 'flex', gap: 8 } },
                      button(t('collabSave'), saveProject, { primary: true }),
                      projectForm.id !== '' ? button(t('collabDelete'), () => removeProject(projectForm.id), {}) : null,
                      button(t('collabCancel'), () => setProjectForm(null), {})))
                : null,              h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' } },
                h('input', {
                  value: collabTarget,
                  onChange: (event) => saveTarget(event.target.value),
                  placeholder: t('collabTarget'),
                  spellCheck: false,
                  style: {
                    flex: '1 1 0',
                    minWidth: 0,
                    padding: '6px 9px',
                    fontSize: 12,
                    borderRadius: 8,
                    border: '1px solid ' + line,
                    background: raised,
                    color: ink,
                  },
                })),
              h('p', { style: { margin: '8px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } }, t('collabTargetHint')),
              h('p', { style: { margin: '4px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } }, t('collabHint')),
              collab.state === 'error'
                ? h('p', { style: { margin: '8px 0 0', fontSize: 12, lineHeight: '18px', color: bad } }, collab.error)
                : null,
              collab.state === 'done' && collab.reply !== ''
                ? h('pre', {
                    style: {
                      margin: '10px 0 0',
                      padding: '10px 12px',
                      maxHeight: 260,
                      overflow: 'auto',
                      borderRadius: 10,
                      background: sunken,
                      border: '1px solid ' + line,
                      fontSize: 12,
                      lineHeight: '18px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      fontFamily: 'inherit',
                      color: ink,
                    },
                  }, collab.reply)
                : null,
              collab.state === 'done' && collab.at !== ''
                ? h('p', { style: { margin: '6px 0 0', fontSize: 11, color: dim } }, 'docs/collab/' + collab.at + '.md')
                : null),
            h('p', { style: { margin: '16px 0 0', paddingTop: 12, borderTop: '1px solid ' + line, fontSize: 11.5, lineHeight: '17px', color: dim } }, t('loginHint')),
            h('p', { style: { margin: '6px 0 0', fontSize: 11.5, lineHeight: '17px', color: dim } }, t('routeHint')),
          ),
        );
      };
    }

    /** "how long ago" for the bridge heartbeat, in seconds, clamped at 0. */
    function secondsAgo(iso) {
      const then = Date.parse(String(iso || ''));
      if (!Number.isFinite(then)) return '?';
      return String(Math.max(0, Math.round((Date.now() - then) / 1000)));
    }

    /** Contribute the ChatGPT entry to the sidebar with the panel it opens. */

    /**
     * Bridge: pull queued jobs from the Host and drive the sidebar ChatGPT tab.
     * Started from apply(); the panel above it is pure UI, so this half stays
     * headless apart from the status rows the card renders from /bridge/state.
     */
    function installBridge(ctx) {
    const BASE = '/plugins/dsh-chatgpt-panel/bridge'
    const SEL = 'webview[data-sidebar-browser-frame]'
    const POLL_MS = 2000
    const GUEST_TIMEOUT_MS = 30000

    let busy = false
    let paused = false
    let ctxRef = null

    function openConsole(url) {
      try {
        const ctx = ctxRef
        if (!ctx || typeof ctx.get !== 'function') return { opened: false, reason: 'no-ctx' }
        const layout = ctx.get('layout')
        const sidebar = ctx.get('sidebarRight')
        if (!sidebar || typeof sidebar.openTab !== 'function') return { opened: false, reason: 'no-sidebar' }
        if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
        sidebar.openTab('browser', { params: { url } })
        return { opened: true }
      } catch (error) {
        return { opened: false, reason: String(error?.message ?? error) }
      }
    }

    const now = () => Date.now()
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function webviews() {
      return Array.from(document.querySelectorAll('webview'))
    }

    function tabUrl(element) {
      try {
        const value = typeof element.getURL === 'function' ? element.getURL() : ''
        return value || element.getAttribute('src') || ''
      } catch {
        return ''
      }
    }

    function isChatGPT(url) {
      return /^https:\/\/([a-z0-9-]+\.)?chatgpt\.com\//i.test(url)
    }

    function conversationIdOf(url) {
      const match = /\/c\/([0-9a-zA-Z_-]{8,80})/.exec(url || '')
      return match ? match[1] : ''
    }

    function pickWebview(job) {
      const list = webviews()
        .filter((element) => element.isConnected !== false)
        .map((element) => {
          let width = 0;
          try {
            width = element.getBoundingClientRect().width;
          } catch {
            width = 0;
          }
          return { element, url: tabUrl(element), width };
        })
      const chatgpt = list.filter((tab) => isChatGPT(tab.url))
      // Prefer the tab that is actually on screen: a hidden or detached tab may
      // accept executeJavaScript and then never answer, which reads as a hung guest.
      const visible = chatgpt.filter((tab) => tab.width > 0)
      const pool = visible.length > 0 ? visible : chatgpt
      const wanted = String(job && job.url ? job.url : '').trim()
      if (wanted) {
        const base = wanted.split('?')[0]
        const same = pool.find((tab) => tab.url === base || tab.url.startsWith(base))
        if (same) return { element: same.element, url: same.url, matched: 'requested-url' }
      }
      if (job && job.conversationId) {
        const exact = pool.find((tab) => conversationIdOf(tab.url) === job.conversationId)
        if (exact) return { element: exact.element, url: exact.url, matched: 'conversation' }
      }
      if (pool.length > 0) return { element: pool[0].element, url: pool[0].url, matched: visible.length > 0 ? 'first-chatgpt' : 'first-chatgpt-hidden' }
      return null
    }

    async function guest(element, code, timeoutMs = GUEST_TIMEOUT_MS) {
      let timer = null
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('GUEST_TIMEOUT')), timeoutMs)
      })
      try {
        return await Promise.race([element.executeJavaScript(code), timeout])
      } finally {
        clearTimeout(timer)
      }
    }

    // Injected into every guest snippet.
    const PICKER = `
      const pickComposer = () => {
        const nodes = Array.from(document.querySelectorAll('div[contenteditable="true"].ProseMirror, div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea')).filter((node) => !node.closest('.writing-block-editor'));
        const ranked = nodes.map((node) => {
          const rect = node.getBoundingClientRect();
          const visible = rect.height > 10 && rect.width > 80 && rect.top > -20 && rect.top < window.innerHeight;
          const chatLike = !!node.closest('[class*="text-size-chat"]');
          const nearBottom = Math.abs(rect.bottom - window.innerHeight);
          return { node, score: (visible ? 200 : 0) + (chatLike ? 60 : 0) - nearBottom / 10 - Math.abs(rect.top) / 1000 };
        }).sort((a, b) => b.score - a.score);
        return ranked.length ? ranked[0].node : null;
      };
    `

    /**
     * Context-limit detection, shared by SNAPSHOT and the CONTINUE action.
     *
     * ChatGPT's wording moves around (Chinese UI, A/B copy, "context window"
     * banners), so this is a text sweep over the page plus the buttons that could
     * carry the "continue in a new chat" rollover. It never throws and never
     * clicks anything by itself.
     */
    const LIMIT_DETECT = `
      const detectLimit = () => {
        const patterns = [
          /(?:对话|会话|聊天)(?:太|过)(?:长|多)/,
          /(?:达到|超出|超过).{0,8}(?:上下文|长度|上限|限制)/,
          /上下文.{0,6}(?:上限|限制|长度)/,
          /this (?:conversation|chat) is (?:too long|at (?:its )?(?:maximum|limit))/i,
          /(?:reached|exceeded) the (?:maximum|limit|context)/i,
          /context (?:window|length)/i,
          /continue (?:this|in a new) (?:chat|conversation)/i,
          /start a new (?:chat|conversation)/i,
          /继续(?:这个|此|该)?(?:对话|会话|聊天)/,
          /在新(?:的)?(?:对话|会话|聊天)中继续/,
          /接续此?(?:对话|会话)/
        ];
        const body = (document.body && document.body.innerText) ? document.body.innerText : '';
        let hit = null;
        for (const pattern of patterns) {
          const match = pattern.exec(body);
          if (match) { hit = { pattern: String(pattern), text: match[0], at: match.index }; break; }
        }
        const clickable = Array.from(document.querySelectorAll('button, a, [role="button"]'));
        const candidates = clickable.map((node) => {
          const label = ((node.getAttribute('aria-label') || '') + ' ' + (node.innerText || '')).replace(/\\s+/g, ' ').trim();
          return { node, label };
        }).filter((item) => /继续|接续|新对话|新会话|新聊天|开启新聊天|continue|new chat/i.test(item.label)).slice(0, 8)
          .map((item) => ({
            label: item.label.slice(0, 120),
            tag: item.node.tagName,
            disabled: item.node.disabled === true || item.node.getAttribute('aria-disabled') === 'true',
            href: item.node.getAttribute('href') || null
          }));
        return {
          hit: hit !== null,
          text: hit ? body.slice(Math.max(0, hit.at - 80), Math.min(body.length, hit.at + 160)).replace(/\\s+/g, ' ') : '',
          candidates
        };
      };
    `
    const SNAPSHOT = `(() => {
      ${PICKER}
      ${LIMIT_DETECT}
      const composer = pickComposer();
      const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'));
      const finals = assistants.filter((n) => n.hasAttribute('data-final-response'));
      return {
        url: location.href,
        title: (document.title || '').slice(0, 160),
        readyState: document.readyState,
        composerPresent: !!composer,
        // Zero-width characters (ProseMirror leaves them behind) must not count as a draft.
        composerTextLength: composer ? String(composer.innerText || composer.value || '').replace(/[\\s\\u200b-\\u200f\\u2060\\ufeff]+/g, '').length : 0,
        composerText: composer ? ((composer.innerText || composer.value || '')).slice(0, 600) : '',
        sendButton: !!document.querySelector('[data-testid="send-button"]'),
        stopPresent: !!document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]'),
        loginButton: !!document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]'),
        challenge: /just a moment|verify you are human|请稍候|请验证/i.test(document.title || ''),
        turns: document.querySelectorAll('[data-turn-key]').length,
        userCount: document.querySelectorAll('[data-user-message-bubble]').length,
        lastUserText: (() => {
          const bubbles = document.querySelectorAll('[data-user-message-bubble]');
          const last = bubbles[bubbles.length - 1];
          return last ? (last.innerText || '').replace(/\\s+/g, ' ').slice(0, 400) : '';
        })(),
        assistantCount: assistants.length,
        finalCount: finals.length,
        streamingCount: assistants.filter((n) => n.getAttribute('data-is-streaming') === 'true').length,
        lastAssistantKey: (() => {
          const node = assistants[assistants.length - 1];
          if (!node) return null;
          const turn = node.closest('[data-turn-key]');
          return (turn ? turn.getAttribute('data-turn-key') : null) || node.getAttribute('data-message-id') || null;
        })(),
        lastFinalKey: (() => {
          const node = finals[finals.length - 1];
          if (!node) return null;
          const turn = node.closest('[data-turn-key]');
          return (turn ? turn.getAttribute('data-turn-key') : null) || node.getAttribute('data-message-id') || null;
        })(),
        contextLimit: (() => { const found = detectLimit(); return found.hit ? found : null; })()
      };
    })()`

    // Escape hatch for a page jammed by a broken saved draft ("清空草稿" interstitial):
    // click the clear-draft control, then reload so the conversation opens normally.
    const RESET = `(() => {
      const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const hit = buttons.find((b) => /清空草稿|清除草稿|清空|Clear draft|Start over/i.test(((b.innerText || '') + '|' + (b.getAttribute('aria-label') || ''))));
      if (!hit) return { ok: false, reason: 'no-clear-draft-button', seen: buttons.slice(0, 40).map((b) => (b.innerText || '').trim().slice(0, 16)).filter(Boolean) };
      hit.click();
      return { ok: true, clicked: (hit.innerText || '').trim().slice(0, 20) };
    })()`

    // Diagnostics: what the page actually holds right now (no side effects).
    const PEEK = `(() => {
      ${PICKER}
      const composer = pickComposer();
      const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'));
      const describe = (node, index) => {
        const turn = node.closest('[data-turn-key]');
        const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node;
        const idNode = node.querySelector('[data-chatgpt-selection-message-id]');
        return {
          index,
          turnKey: turn ? turn.getAttribute('data-turn-key') : null,
          messageId: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
          final: node.hasAttribute('data-final-response'),
          streaming: node.getAttribute('data-is-streaming'),
          length: (body.innerText || '').length,
          head: (body.innerText || '').replace(/\\s+/g, ' ').slice(0, 60)
        };
      };
      return {
        url: location.href,
        turns: document.querySelectorAll('[data-turn-key]').length,
        userCount: document.querySelectorAll('[data-user-message-bubble]').length,
        assistantCount: assistants.length,
        composerTextLength: composer ? String(composer.innerText || composer.value || '').replace(/\\s+/g, '').length : 0,
        stopPresent: !!document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]'),
        assistants: assistants.map(describe),
        tail: (document.body.innerText || '').slice(-1200)
      };
    })()`

    const SEND = (text, replaceExisting) => `(async () => {
      ${PICKER}
      const text = ${JSON.stringify(text)};
      const replace = ${replaceExisting ? 'true' : 'false'};
      const composer = pickComposer();
      if (!composer) return { ok: false, reason: 'composer-missing' };
      const existing = composer.innerText || composer.value || '';
      if (replace && existing.trim() === text.trim()) {
        // A previous attempt already typed this exact text (crash between SEND and
        // SUBMIT). Typing it again would double the message, so only submit.
        return { ok: true, already: true, composerTextLength: existing.length };
      }
      if (!replace && existing.trim().length > 0) {
        return { ok: false, reason: 'composer-not-empty', composerTextLength: existing.length, composerText: existing.slice(0, 300) };
      }
      composer.focus();
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), 'value');
        if (descriptor && descriptor.set) descriptor.set.call(composer, text); else composer.value = text;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        return { ok: true, inserted: composer.value === text, method: 'value', composerTextLength: composer.value.length };
      }
      const range = document.createRange();
      range.selectNodeContents(composer);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const norm = (input) => (input || '').replace(/\\s+/g, '');
      const expected = norm(text);
      const clearComposer = () => {
        try {
          const clearRange = document.createRange();
          clearRange.selectNodeContents(composer);
          const clearSelection = window.getSelection();
          clearSelection.removeAllRanges();
          clearSelection.addRange(clearRange);
          document.execCommand('delete');
        } catch {}
      };
      document.execCommand('insertText', false, text);
      await new Promise((resolve) => setTimeout(resolve, 200));
      let method = 'insert';
      let inserted = norm(composer.innerText || composer.value || '') === expected;
      if (!inserted) {
        // 长交接包偶尔被 execCommand 截断：清空后用真实 paste 事件再灌一次。
        clearComposer();
        await new Promise((resolve) => setTimeout(resolve, 120));
        try {
          const data = new DataTransfer();
          data.setData('text/plain', text);
          composer.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 250));
        method = 'paste';
        inserted = norm(composer.innerText || composer.value || '') === expected;
      }
      const value = composer.innerText || composer.value || '';
      return { ok: true, inserted, method, composerTextLength: value.length, composerText: value.slice(0, 400) };
    })()`

    // Click the real send control when it exists; report what it tried so the
    // renderer can escalate to a native key event.
    const SUBMIT = `(() => {
      ${PICKER}
      const composer = pickComposer();
      const scope = composer ? (composer.closest('form') || composer.parentElement || document.body) : document.body;
      const matches = (node) => /发送|Send/i.test((node.getAttribute('aria-label') || '') + '|' + (node.getAttribute('data-testid') || '') + '|' + (node.getAttribute('title') || ''));
      const buttons = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((node) => matches(node) && node.disabled !== true && node.getAttribute('aria-disabled') !== 'true');
      const button = buttons[buttons.length - 1];
      if (button) {
        button.click();
        return { clicked: true, method: 'button', label: (button.getAttribute('aria-label') || button.getAttribute('data-testid') || '').slice(0, 40) };
      }
      if (composer) {
        composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        return { clicked: true, method: 'synthetic-enter' };
      }
      return { clicked: false, method: 'none' };
    })()`

    /**
     * Context-limit rollover: click the "continue in a new chat" control ChatGPT
     * offers when the thread fills up. The caller waits for the URL to change and
     * then re-sends the pending question in the new thread.
     */
    const CONTINUE = `(() => {
      const patterns = /继续|接续|新对话|新会话|新聊天|开启新聊天|continue|new chat/i;
      const nodes = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const candidates = nodes.map((node) => {
        const label = ((node.getAttribute('aria-label') || '') + ' ' + (node.innerText || '')).replace(/\\s+/g, ' ').trim();
        return { node, label };
      }).filter((item) => patterns.test(item.label) && item.node.disabled !== true && item.node.getAttribute('aria-disabled') !== 'true');
      const pick = candidates.find((item) => /继续|接续|continue/i.test(item.label)) || candidates[0];
      if (!pick) return { clicked: false, reason: 'no-continue-control' };
      try { pick.node.scrollIntoView({ block: 'center' }); } catch {}
      pick.node.click();
      return { clicked: true, label: pick.label.slice(0, 120), href: pick.node.getAttribute('href') || null };
    })()`
    const SCAN = `(() => {
      ${PICKER}
      const composer = pickComposer();
      const describe = (node) => ({
        tag: node.tagName,
        testid: node.getAttribute('data-testid'),
        aria: node.getAttribute('aria-label'),
        title: node.getAttribute('title'),
        disabled: node.disabled === true || node.getAttribute('aria-disabled') === 'true',
        id: node.id || null,
        text: (node.innerText || '').trim().slice(0, 24),
        html: node.outerHTML.slice(0, 260)
      });
      const editors = Array.from(document.querySelectorAll('div[contenteditable="true"], textarea')).map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          tag: node.tagName,
          id: node.id || null,
          testid: node.getAttribute('data-testid'),
          role: node.getAttribute('role'),
          cls: String(node.className || '').slice(0, 70),
          inWritingBlock: !!node.closest('.writing-block-editor'),
          textLength: (node.innerText || node.value || '').length,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
        };
      }).slice(0, 8);
      const formScope = composer ? (composer.closest('form') || composer.parentElement) : null;
      return {
        url: location.href,
        title: document.title,
        turns: document.querySelectorAll('[data-turn-key]').length,
        userCount: document.querySelectorAll('[data-user-message-bubble]').length,
        assistantCount: document.querySelectorAll('[data-chatgpt-assistant-response]').length,
        finalCount: document.querySelectorAll('[data-final-response]').length,
        pickedComposer: composer ? String(composer.className || '').slice(0, 60) : null,
        composerTextLength: composer ? ((composer.innerText || composer.value || '').length) : 0,
        composerRowHtml: formScope ? formScope.outerHTML.slice(0, 900) : null,
        editors,
        formButtons: formScope ? Array.from(formScope.querySelectorAll('button, [role="button"]')).map(describe).slice(0, 12) : [],
        sendCandidates: Array.from(document.querySelectorAll('button, [role="button"]')).filter((node) => /发送|Send/i.test((node.getAttribute('aria-label') || '') + '|' + (node.getAttribute('data-testid') || '') + '|' + (node.getAttribute('title') || ''))).map(describe).slice(0, 6),
        allButtons: Array.from(document.querySelectorAll('button')).map(describe).slice(0, 60)
      };
    })()`

    // Per-turn correlation snapshot (R6.3): every turn row carries its turnKey,
    // the assistant message id and the basis on which they were tied together.
    // Text is never returned — only a cheap hash and a length — so evidence can
    // be committed without leaking conversation content.
    const TURN_SCAN = `(() => {
      const hash = (s) => {
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
        return h.toString(16).padStart(8, '0');
      };
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const turns = Array.from(document.querySelectorAll('[data-turn-key]'));
      const rows = turns.map((turn, index) => {
        const turnKey = turn.getAttribute('data-turn-key');
        const userBubble = turn.querySelector('[data-user-message-bubble]');
        const userText = userBubble ? norm(userBubble.innerText || '') : '';
        const assistants = Array.from(turn.querySelectorAll('[data-chatgpt-assistant-response]'));
        const finals = assistants.filter((node) => node.hasAttribute('data-final-response'));
        const node = finals[finals.length - 1] || null;
        const body = node ? (node.querySelector('[data-markdown-text-style="assistant-message"]') || node) : null;
        const idNode = node ? node.querySelector('[data-chatgpt-selection-message-id]') : null;
        const owner = node ? node.closest('[data-turn-key]') : null;
        const ownerKey = owner ? owner.getAttribute('data-turn-key') : null;
        const basis = [];
        if (userBubble) basis.push('user.owner===turn');
        if (node) {
          basis.push('assistant.owner===turn=' + (userBubble && ownerKey === turnKey));
          basis.push('messageId<-data-chatgpt-selection-message-id');
        }
        return {
          index,
          turnKey,
          user: userBubble ? { len: userText.length, hash: hash(userText) } : null,
          assistant: node ? {
            len: norm(body.innerText || '').length,
            hash: hash(norm(body.innerText || '')),
            messageId: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
            final: node.hasAttribute('data-final-response'),
            streaming: node.getAttribute('data-is-streaming')
          } : null,
          assistantCount: assistants.length,
          sameTurn: !!userBubble && !!node && ownerKey === turnKey,
          basis
        };
      });
      const idCounts = {};
      rows.forEach((row) => {
        const id = row.assistant && row.assistant.messageId;
        if (id) idCounts[id] = (idCounts[id] || 0) + 1;
      });
      rows.forEach((row) => {
        const id = row.assistant && row.assistant.messageId;
        if (id && idCounts[id] > 1) row.assistant.duplicateMessageId = true;
      });
      const turnKeys = rows.map((row) => row.turnKey);
      const assistantNodes = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'));
      return {
        url: location.href,
        conversationId: (() => {
          const match = location.pathname.match(/\\/c\\/([0-9a-f-]{8,})/i);
          return match ? match[1] : null;
        })(),
        scannedAt: new Date().toISOString(),
        counts: {
          turns: turns.length,
          users: document.querySelectorAll('[data-user-message-bubble]').length,
          assistants: assistantNodes.length,
          finals: document.querySelectorAll('[data-final-response]').length
        },
        rows,
        issues: {
          duplicateTurnKeys: rows.filter((row) => turnKeys.indexOf(row.turnKey) !== rows.findIndex((other) => other.turnKey === row.turnKey)).length,
          duplicateMessageIds: rows.filter((row) => row.assistant && row.assistant.duplicateMessageId).length,
          orphanAssistants: assistantNodes.filter((node) => !node.closest('[data-turn-key]')).length,
          assistantMissing: rows.filter((row) => !row.assistant).length,
          turnMismatch: rows.filter((row) => row.assistant && !row.sameTurn).length
        }
      };
    })()`

    const EXTRACT_LAST = `(() => {
      const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'));
      const finals = assistants.filter((n) => n.hasAttribute('data-final-response'));
      const node = finals[finals.length - 1];
      if (!node) return { error: 'no-final-response' };
      const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node;
      const turn = node.closest('[data-turn-key]');
      const user = turn ? turn.querySelector('[data-user-message-bubble]') : null;
      return {
        text: body.innerText || '',
        turnKey: turn ? turn.getAttribute('data-turn-key') : null,
        messageId: (() => {
          const idNode = node.querySelector('[data-chatgpt-selection-message-id]');
          return idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null;
        })(),
        userText: user ? (user.innerText || '').slice(0, 2000) : null,
        final: node.hasAttribute('data-final-response'),
        url: location.href
      };
    })()`

    async function post(path, body) {
      const response = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return response.json()
    }

    async function report(id, ok, payload = {}) {
      try {
        await post('/done', { id, ok, clientId: CLIENT_ID, ...payload })
      } catch (error) {
        console.warn('[gpt-bridge] report failed', String(error?.message ?? error))
      }
    }

    // executeJavaScript does not settle while the guest is navigating, so a page
    // that is mid-load must not look like a hung guest: race the event instead.
    function waitGuestEvent(element, names, budgetMs) {
      return new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          for (const name of names) element.removeEventListener(name, finish)
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          for (const name of names) element.removeEventListener(name, finish)
          resolve(false)
        }, budgetMs)
        for (const name of names) element.addEventListener(name, finish)
      })
    }

    let lastGuestError = null

    async function safeGuest(element, code, budgetMs) {
      try {
        const value = await guest(element, code, budgetMs)
        if (value === null || value === undefined) lastGuestError = 'EMPTY_RESULT'
        return value
      } catch (error) {
        lastGuestError = String(error?.message ?? error)
        return null
      }
    }

    async function waitForComposer(element, budgetMs) {
      const until = now() + budgetMs
      let last = null
      while (now() < until) {
        const snap = await safeGuest(element, SNAPSHOT)
        if (snap) last = snap
        if (snap && snap.challenge) return { error: 'CHALLENGE', snap }
        if (snap && snap.loginButton && !snap.composerPresent) return { error: 'NOT_LOGGED_IN', snap }
        if (snap && snap.composerPresent) return { snap }
        await sleep(800)
      }
      return { error: 'COMPOSER_TIMEOUT', snap: last, guestError: lastGuestError }
    }

    function normalizeText(value) {
      return String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    // Wait until the conversation stops moving (history painted, no streaming),
    // so the pre-send baseline cannot be "empty page that paints an old reply".
    async function settle(element, initial, budgetMs = 12000) {
      let previousKey = ''
      let stableFor = 0
      let snapshot = initial
      const until = now() + budgetMs
      while (now() < until) {
        snapshot = (await safeGuest(element, SNAPSHOT)) || snapshot
        const key = [snapshot.turns, snapshot.userCount, snapshot.assistantCount, snapshot.finalCount, snapshot.composerTextLength].join('|')
        stableFor = key === previousKey ? stableFor + 1 : 1
        previousKey = key
        if (stableFor >= 2 && snapshot.streamingCount === 0 && snapshot.stopPresent === false) return snapshot
        await sleep(450)
      }
      return snapshot
    }

    async function runJob(job, assigned) {
      const started = now()
      const fail = (error, meta) => report(job.id, false, { error, meta })
      try {
        let target = assigned
          ? { element: assigned, url: tabUrl(assigned), matched: 'assigned' }
          : pickWebview(job)
        if (!target) {
          const opened = openConsole(job.url || 'https://chatgpt.com/')
          console.info('[gpt-bridge] open console', opened)
          const until = now() + 30000
          while (!target && now() < until) {
            await sleep(700)
            target = pickWebview(job)
          }
          if (!target) return fail('NO_WEBVIEW', { hint: '侧边栏里先打开一次 ChatGPT（Browser 标签）' })
        }

        const wanted = job.url || (job.conversationId ? 'https://chatgpt.com/c/' + job.conversationId : '')
        const wantedBase = wanted ? wanted.split('?')[0] : ''
        const alreadyThere = wantedBase !== '' && (target.url === wantedBase || target.url.startsWith(wantedBase))
        if (wanted && !alreadyThere && conversationIdOf(target.url) !== job.conversationId) {
          try {
            target.element.loadURL(wanted)
          } catch {
            await safeGuest(target.element, `location.href = ${JSON.stringify(wanted)}, true`)
          }
          await waitGuestEvent(target.element, ['dom-ready', 'did-finish-load', 'did-fail-load'], 45000)
          await sleep(400)
        }

        const isDeadPage = (snap) => {
          const url = String((snap && snap.url) || '')
          return url.startsWith('chrome-error://') || url.startsWith('about:blank') || url === ''
        }
        let lastFail = null
        const watchFail = (element) => {
          try {
            element.addEventListener('did-fail-load', (event) => {
              lastFail = { code: event.errorCode, desc: event.errorDescription, url: event.validatedURL }
            }, { once: true })
          } catch {
            lastFail = null
          }
        }
        let ready = await waitForComposer(target.element, 45000)
        if (ready.error && isDeadPage(ready.snap)) {
          // The live page died (crash, aborted navigation, failed load). First reload in
          // place; if the guest stays on chrome-error, open a brand-new sidebar tab, which
          // is the only way back to a working page when the old webview is wedged.
          const reloadUrl = wanted || 'https://chatgpt.com/'
          watchFail(target.element)
          try {
            target.element.reload()
          } catch {
            try {
              target.element.loadURL(reloadUrl)
            } catch {
              await safeGuest(target.element, `location.href = ${JSON.stringify(reloadUrl)}, true`)
            }
          }
          await waitGuestEvent(target.element, ['dom-ready', 'did-finish-load', 'did-fail-load'], 45000)
          await sleep(1000)
          ready = await waitForComposer(target.element, 25000)
          if (ready.error && isDeadPage(ready.snap)) {
            const before = new Set(webviews())
            let opened = null
            try {
              opened = openConsole(reloadUrl)
            } catch (error) {
              opened = String(error)
            }
            const until = now() + 40000
            while (now() < until) {
              await sleep(700)
              const fresh = webviews().filter((element) => !before.has(element) && isChatGPT(tabUrl(element)))
              if (fresh.length > 0) {
                target = { element: fresh[0], url: tabUrl(fresh[0]), matched: 'opened-new-tab' }
                break
              }
            }
            if (target.matched === 'opened-new-tab') {
              watchFail(target.element)
              await waitGuestEvent(target.element, ['dom-ready', 'did-finish-load', 'did-fail-load'], 45000)
              await sleep(1200)
              ready = await waitForComposer(target.element, 30000)
            } else {
              lastFail = { code: null, desc: 'no new chatgpt tab after openConsole ' + String(opened), url: reloadUrl }
            }
          }
        }
        if (ready.error) {
          const dead = isDeadPage(ready.snap)
          return fail(dead ? 'PAGE_LOAD_FAILED' : ready.error, {
            snapshot: ready.snap ?? null,
            guestError: ready.guestError ?? null,
            lastFail,
            url: target.url,
            matched: target.matched,
            webviews: webviews().map((element) => tabUrl(element)).slice(0, 8),
            hint: dead
              ? '侧边栏的 ChatGPT 标签停在 Chromium 错误页（chrome-error://）：点该标签的刷新，或检查代理/网络后再启动'
              : undefined,
          })
        }

        if (/\[\[scan-turns\]\]/i.test(job.text)) {
          const snapshot = await guest(target.element, TURN_SCAN)
          return report(job.id, true, { reply: JSON.stringify(snapshot, null, 2), meta: { scanTurns: true } })
        }

        if (/\[\[scan\]\]/i.test(job.text)) {
          const scan = await guest(target.element, SCAN)
          return report(job.id, true, { reply: JSON.stringify(scan, null, 2), meta: { scan: true } })
        }

        if (/\[\[peek\]\]/i.test(job.text)) {
          const peek = await guest(target.element, PEEK)
          return report(job.id, true, { reply: JSON.stringify(peek, null, 2), meta: { peek: true } })
        }

        // "[[reset]]" = the page is stuck on a broken saved draft; clear it and reload.
        if (/\[\[reset\]\]/i.test(job.text)) {
          const reset = await guest(target.element, RESET)
          if (reset.ok) await guest(target.element, '(() => { setTimeout(() => location.reload(), 50); return true; })()')
          await new Promise((resolve) => setTimeout(resolve, 4000))
          const after = await guest(target.element, PEEK)
          return report(job.id, true, { reply: JSON.stringify({ reset, after }, null, 2), meta: { reset: true } })
        }

        // "[[exec]]" = run arbitrary JS inside the sidebar's ChatGPT page. The page
        // lives in an Electron webview that browser extensions cannot attach to, so
        // this queue is the only control channel into it.
        if (/^\[\[exec\]\]/i.test(job.text)) {
          const script = job.text.replace(/^\[\[exec\]\]\s*/i, '')
          const began = now()
          try {
            const result = await guest(target.element, `(async () => { ${script} })()`, 120000)
            return report(job.id, true, { reply: JSON.stringify({ ok: true, result: result ?? null, ms: now() - began }), meta: { exec: true } })
          } catch (error) {
            return report(job.id, false, {
              error: 'EXEC_FAILED',
              reply: JSON.stringify({ ok: false, error: String(error?.message ?? error), ms: now() - began }),
              meta: { exec: true },
            })
          }
        }

        // "[[force]]" = the composer may already hold a draft; overwrite it and
        // record what was replaced.
        const forced = /^\[\[force\]\]\s*/i.test(job.text)
        const outgoing = forced ? job.text.replace(/^\[\[force\]\]\s*/i, '') : job.text
        // First characters of what we send: the page echoes them in the user bubble,
        // so they are how the driver tells "our" answer from a freshly painted old one.
        const probe = normalizeText(outgoing).slice(0, 24)

        let baseline = await settle(target.element, ready.snap)
        // A draft that is just our own text left over from a crashed attempt is not a
        // conflict: SEND sees it as "already typed" and only submits.
        const sameAsOutgoing = baseline.composerTextLength > 0 &&
          normalizeText(baseline.composerText).replace(/\s+/g, '') === normalizeText(outgoing).replace(/\s+/g, '')
        let draftReplaced = null
        if (baseline.composerTextLength > 0 && !sameAsOutgoing) {
          if (!forced) {
            return fail('DRAFT_PRESENT', {
              composerTextLength: baseline.composerTextLength,
              draftText: baseline.composerText,
              hint: '正文前加 [[force]] 可覆盖输入框里的草稿 (b150)',
            })
          }
          draftReplaced = { beforeLength: baseline.composerTextLength, beforeText: baseline.composerText }
        }

        /** Wait for a settled reply; surfaces a context-limit banner instead of timing out. */
        async function waitReply(base) {
          const baseFinalKey = base.lastFinalKey || null
          const baseFinalCount = base.finalCount
          let stableKey = ''
          let stableFor = 0
          let skippedOld = 0
          while (now() < deadline) {
            snapshot = await guest(target.element, SNAPSHOT)
            if (!snapshot) break
            if (snapshot.contextLimit) {
              return { contextLimit: snapshot.contextLimit, snapshot }
            }
            const newer =
              (snapshot.lastFinalKey != null && snapshot.lastFinalKey !== baseFinalKey) ||
              snapshot.finalCount > baseFinalCount ||
              snapshot.assistantCount > base.assistantCount
            const idle = snapshot.streamingCount === 0 && snapshot.stopPresent === false
            if (newer && idle) {
              const key = [snapshot.assistantCount, snapshot.finalCount, snapshot.turns, snapshot.lastFinalKey].join('|')
              stableFor = key === stableKey ? stableFor + 1 : 1
              stableKey = key
              if (stableFor >= 2) {
                const candidate = await guest(target.element, EXTRACT_LAST)
                if (candidate && !candidate.error && candidate.final === true) {
                  const sameAsBaseline =
                    baseFinalKey != null && candidate.turnKey != null && candidate.turnKey === baseFinalKey
                  const answerToUs =
                    probe.length === 0 ||
                    !candidate.userText ||
                    normalizeText(candidate.userText).includes(probe.slice(0, 10))
                  if (!sameAsBaseline && answerToUs) return { extracted: candidate }
                  skippedOld += 1
                }
              }
            } else {
              stableKey = ''
              stableFor = 0
            }
            await sleep(700)
          }
          return { timedOut: true, skippedOld, snapshot, baseFinalKey, baseFinalCount }
        }

        const deadline = now() + Math.min(job.timeoutMs || 180000, 600000)
        let extracted = null
        let rollovers = 0
        let contextInfo = null
        let sent = null
        let attempts = []
        let observed = false
        let alreadyTyped = false
        let lastWait = null

        while (extracted === null) {
          sent = await guest(target.element, SEND(outgoing, forced || rollovers > 0))
          if (!sent || sent.ok !== true) return fail('SEND_FAILED', { stage: 'send', sent })
          alreadyTyped = sent.already === true;
          if (!alreadyTyped && sent.inserted === false) {
            // 输入框里的正文和待发内容对不上（长文被截断），发出去就是半截消息。
            return fail('SEND_INCOMPLETE', { stage: 'send', sent })
          }

          observed = false
          attempts = []
          for (let attempt = 1; attempt <= 3 && !observed; attempt++) {
            const submit = await guest(target.element, SUBMIT)
            attempts.push(submit)
            if (submit && submit.method === 'button') {
              // A real click should be enough; give it a moment.
            } else {
              // Synthetic Enter is ignored by this build; escalate to a native key.
              try {
                target.element.focus()
                target.element.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
                target.element.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
                attempts[attempts.length - 1].native = true
              } catch (error) {
                attempts[attempts.length - 1].nativeError = String(error?.message ?? error)
              }
            }
            // 这一版 ChatGPT 里最新气泡还没挂 [data-user-message-bubble]，所以按正文 / 轮次 / 回答数三重判断。
            const verifyUntil = now() + 12000
            while (now() < verifyUntil) {
              snapshot = await guest(target.element, SNAPSHOT)
              if (snapshot) {
                const echoed = probe.length > 0 && normalizeText(snapshot.lastUserText).includes(probe.slice(0, 10))
                if (echoed || snapshot.userCount > baseline.userCount || snapshot.assistantCount > baseline.assistantCount) {
                  observed = true
                  break
                }
              }
              await sleep(400)
            }
          }
          if (!observed) {
            // 满窗口的旧对话会让输入框吞掉回车：先点「开启新聊天」，在新会话里重发。
            await sleep(1500)
            const later = await guest(target.element, SNAPSHOT)
            if (later) snapshot = later
            const stuck = (snapshot && snapshot.contextLimit) || (baseline && baseline.contextLimit) || null
            if (stuck && rollovers < 2) {
              const oldConversationId = conversationIdOf(target.element.getURL ? target.element.getURL() : target.url)
              const continued = await guest(target.element, CONTINUE)
              if (!continued || continued.clicked !== true) {
                return fail('CONTEXT_LIMIT', {
                  stage: 'submit-rollover',
                  banner: stuck,
                  continueAttempt: continued ?? null,
                  oldConversationId,
                  baseline,
                  snapshot,
                })
              }
              const untilNew = now() + 90000
              let newUrl = ''
              while (now() < untilNew) {
                await sleep(1000)
                const fresh = await guest(target.element, SNAPSHOT)
                if (fresh && fresh.url && conversationIdOf(fresh.url) !== oldConversationId) {
                  newUrl = fresh.url
                  break
                }
              }
              if (newUrl === '') {
                return fail('CONTEXT_LIMIT', {
                  stage: 'submit-rollover-nav',
                  banner: stuck,
                  continueAttempt: continued,
                  oldConversationId,
                })
              }
              rollovers += 1
              contextInfo = { ...stuck, oldConversationId, newConversationId: conversationIdOf(newUrl), newUrl }
              const freshSnap = await guest(target.element, SNAPSHOT)
              baseline = await settle(target.element, freshSnap, 20000)
              if (!baseline || baseline.composerPresent !== true) {
                return fail('COMPOSER_TIMEOUT', { stage: 'rollover-ready', newUrl, snapshot: baseline })
              }
              continue
            }
            return fail('SEND_NOT_OBSERVED', { stage: 'submit', submitAttempts: attempts, sent, baseline, snapshot })
          }
          // 真正发出去后输入框会被清空；还剩一大段就说明"看起来发了"其实是假信号。
          await sleep(1200)
          const cleared = await guest(target.element, SNAPSHOT)
          if (cleared && cleared.composerTextLength > 50) {
            return fail('SEND_NOT_OBSERVED', { stage: 'submit', reason: 'composer-not-cleared', submitAttempts: attempts, sent, baseline, snapshot: cleared })
          }

          lastWait = await waitReply(baseline)
          if (lastWait.extracted) {
            extracted = lastWait.extracted
            break
          }

          if (lastWait.contextLimit && rollovers < 2) {
            const oldConversationId = conversationIdOf(target.element.getURL ? target.element.getURL() : target.url)
            const continued = await guest(target.element, CONTINUE)
            if (!continued || continued.clicked !== true) {
              return fail('CONTEXT_LIMIT', {
                stage: 'rollover',
                banner: lastWait.contextLimit,
                continueAttempt: continued ?? null,
                oldConversationId,
              })
            }
            let newUrl = ''
            const until = now() + 90000
            while (now() < until) {
              await sleep(1000)
              const fresh = await guest(target.element, SNAPSHOT)
              if (fresh && fresh.url && conversationIdOf(fresh.url) !== oldConversationId) {
                newUrl = fresh.url
                break
              }
            }
            if (newUrl === '') {
              return fail('CONTEXT_LIMIT', {
                stage: 'rollover-nav',
                banner: lastWait.contextLimit,
                continueAttempt: continued,
                oldConversationId,
              })
            }
            rollovers += 1
            const newConversationId = conversationIdOf(newUrl)
            contextInfo = {
              detected: true,
              banner: String(lastWait.contextLimit.text || '').slice(0, 200),
              continueLabel: continued.label ?? null,
              oldConversationId,
              newConversationId,
              rollovers,
            }
            const readyAgain = await waitForComposer(target.element, 45000)
            if (readyAgain.error) {
              return fail(readyAgain.error, { stage: 'rollover-ready', contextLimit: contextInfo })
            }
            baseline = await settle(target.element, readyAgain.snap)
            continue
          }

          if (lastWait.contextLimit) {
            return fail('CONTEXT_LIMIT', { stage: 'rollover-limit', banner: lastWait.contextLimit, rollovers })
          }

          return fail('REPLY_TIMEOUT', {
            stage: 'reply',
            elapsedMs: now() - started,
            baselineFinalKey: lastWait.baseFinalKey,
            baselineFinalCount: lastWait.baseFinalCount,
            skippedOld: lastWait.skippedOld ?? 0,
            lastSnapshot: lastWait.snapshot ?? snapshot,
            contextLimit: snapshot ? snapshot.contextLimit ?? null : null,
          })
        }


        return report(job.id, true, {
          reply: extracted.text,
          meta: {
            elapsedMs: now() - started,
            turnKey: extracted.turnKey,
            messageId: extracted.messageId,
            url: extracted.url,
            submitAttempts: attempts,
            draftReplaced,
            alreadyTyped,
            contextLimit: contextInfo,
            rollovers,
            conversationId: conversationIdOf(extracted.url || ''),
            assistantCount: snapshot ? snapshot.assistantCount : null,
            sentTextEcho: extracted.userText ? extracted.userText.slice(0, 120) : null,
          },
        })
      } catch (error) {
        const message = String(error?.message ?? error)
        // R8: a sidebar closed mid-turn detaches the <webview>; every later
        // executeJavaScript throws. Name it so the failure is unambiguous
        // (the turn is over either way — the renderer that owned it is gone).
        if (/WebView must be attached|destroyed|not attached to the DOM/i.test(message)) {
          return fail('WEBVIEW_GONE', { message, turnLost: true })
        }
        return fail('EXCEPTION', { message, stack: String(error?.stack ?? '').slice(0, 1200) })
      }
    }

    let consecutiveFailures = 0

    // R8.2: one window can hold several sidebars. Each sidebar is its own webview
    // and may run its own turn, so the poller keeps a per-webview table instead
    // of one global `busy` flag.
    const localTurns = new Map()
    const pendingClaims = new Set()
    const MAX_LOCAL_TURNS = 2

    function viewIdOf(element) {
      try {
        return String(element.getWebContentsId?.() ?? '')
      } catch {
        return ''
      }
    }

    async function claimAndRun(element) {
      const view = viewIdOf(element)
      const pageUrl = tabUrl(element)
      const conv = pageUrl ? conversationIdOf(pageUrl) : ''
      let response
      try {
        response = await fetch(
          `${BASE}/job?client=${encodeURIComponent(CLIENT_ID)}&webviews=${webviews().length}&view=${encodeURIComponent(view)}&conv=${encodeURIComponent(conv)}&v=3&code=${BUILD}&pages=${encodeURIComponent(pageUrl || '')}`,
        )
      } catch (error) {
        consecutiveFailures += 1
        if (consecutiveFailures <= 3) console.warn('[gpt-bridge] poll failed', String(error?.message ?? error))
        return
      }
      if (!response.ok) return
      const data = await response.json()
      consecutiveFailures = 0
      // A newer bundle is being served: this page will never be given work again,
      // so heal by reloading once per page load instead of waiting for a manual F5.
      if (data && data.stale && data.required && data.required !== BUILD) {
        if (!sessionStorage.getItem('gpt-bridge-stale-reloaded')) {
          sessionStorage.setItem('gpt-bridge-stale-reloaded', '1')
          setTimeout(() => location.reload(), 80)
        }
        return
      }
      if (!data || !data.job) return
      localTurns.set(element, data.job.id)
      // A run that never settles must not freeze this sidebar forever: the host
      // marks a silent job CLIENT_STALLED, and this is the local belt-and-braces.
      const budgetMs = Math.max(60_000, Math.min(Number(data.job.timeoutMs || 180_000), 600_000)) + 45_000
      let guardTimer = null
      const guard = new Promise((resolve) => {
        guardTimer = setTimeout(() => resolve('budget'), budgetMs)
      })
      try {
        const outcome = await Promise.race([runJob(data.job, element).then(() => 'finished'), guard])
        if (outcome === 'budget') {
          console.warn('[gpt-bridge] job budget exceeded', data.job.id, budgetMs)
          await report(data.job.id, false, { error: 'CLIENT_TIMEOUT', meta: { budgetMs } })
        }
      } finally {
        clearTimeout(guardTimer)
        localTurns.delete(element)
      }
    }

    async function tick() {
      if (paused) return
      if (localTurns.size + pendingClaims.size >= MAX_LOCAL_TURNS) return
      const free = webviews().filter((element) => !localTurns.has(element) && !pendingClaims.has(element))
      for (const element of free) {
        if (localTurns.size + pendingClaims.size >= MAX_LOCAL_TURNS) break
        pendingClaims.add(element)
        void claimAndRun(element).finally(() => pendingClaims.delete(element))
      }
    }

    let timer = null
    let pingTimer = null
    let probeSent = false

    /** Independent heartbeat: keeps /state honest even while a slow job owns `busy`. */
    function ping() {
      try {
        const all = webviews()
        // R8: the webview id is the real lease. Two plugin bundles can share one
        // page (stale bundle next to a fresh one); the host must not hand both a turn.
        const view = all.length > 0 ? String(all[0].getWebContentsId?.() ?? '') : ''
        void post('/ping', {
          clientId: CLIENT_ID,
          webviews: all.length,
          view,
          conv: all.length > 0 ? conversationIdOf(all[0].url) : '',
          code: BUILD,
          hidden: document.visibilityState === 'hidden',
        }).catch(() => {})
      } catch {
        // heartbeat must never throw
      }
    }

      ctxRef = ctx
      paused = false
      if (pingTimer !== null) clearInterval(pingTimer)
      pingTimer = setInterval(ping, 3000)
      void ping()
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void ping() })
      if (timer !== null) clearInterval(timer)
      timer = setInterval(tick, POLL_MS)
      void tick()
      window.addEventListener('beforeunload', () => {
        if (timer) clearInterval(timer)
        if (pingTimer) clearInterval(pingTimer)
        timer = null
        pingTimer = null
        paused = true
      })
      console.info('[chatgpt-panel] bridge poller started', CLIENT_ID)
    }

    function apply(ctx) {
      installBridge(ctx)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'chatgpt-panel: dictionaries');
      const t = ctx.locale.bind(NS);
      const ChatgptPanel = createChatgptPanel(ctx, t);

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, ChatgptPanel),
      );

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 22, label: () => t('panel') }, PanelIcon),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    };
  },
});
