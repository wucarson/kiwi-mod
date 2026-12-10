import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Item } from '../types'

// 工作面板 mod：把這個對話的狀態寫進 ~/.claude/work-panel/tasks.json 給分割面板讀，
// 套用分割面板送來的模型／效能切換，並在底部狀態列顯示一行額度。

const tasks = atom({ plugin: 'work-panel', key: 'tasks' } as const, [], { shape: 'items-1' })
const todos = atom({ plugin: 'work-panel', key: 'todos' } as const, [], { shape: 'items-1' })

async function homeDir($: any) {
  return ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/\\/g, '/')
}
const panelDir = async ($: any) => `${await homeDir($)}/.claude/work-panel`

// ---- 這個對話的狀態 ----
let lastTaskAt = 0
let isBusy = false // Claude 正在回應
type Phase = 'idle' | 'thinking' | 'writing' | 'tool' | 'ask'
let phase: Phase = 'idle'
let phaseTool = ''
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
type Turn = { startedAt: number; endedAt?: number; edits: number; errors: number; tools: number }
let turn: Turn | null = null // 進行中的這一輪
let lastTurn: Turn | null = null // 上一輪
let timeline: { p: Phase; at: number }[] = []
// 權限檢查結果：direct 直接放行／reviewed 審核後放行（自動模式或你）／deny 拒絕／wait 審核中
type Check = { d: 'direct' | 'reviewed' | 'deny' | 'wait'; tool: string; id?: string }
let checks: Check[] = []
let pending: { tool: string; text: string; at: number; id?: string } | null = null
// 權限摘要：Bash 取指令前段、檔案工具取檔名；很長的字串（可能是金鑰）遮掉
function checkText(tool: string, input: any): string {
  const raw = typeof input?.command === 'string' ? input.command : typeof input?.file_path === 'string' ? String(input.file_path).split(/[\\/]/).pop() : typeof input?.url === 'string' ? input.url : ''
  return String(raw ?? '')
    .replace(/[A-Za-z0-9_\-]{24,}/g, '…')
    .replace(/\s+/g, ' ')
    .slice(0, 48)
}
function pushCheck(c: Check) {
  checks.push(c)
  if (checks.length > 40) checks = checks.slice(-40)
}
// 只在階段改變時寫檔
function setPhase($: any, next: Phase, tool = '') {
  if (next === phase && tool === phaseTool) return
  phase = next
  phaseTool = tool
  if (isBusy && timeline.at(-1)?.p !== next) {
    timeline.push({ p: next, at: Date.now() })
    if (timeline.length > 200) timeline = timeline.slice(-200)
  }
  void exportState($, false)
}
let contextPct: number | null = null // 對話內容用量
let ctxParts: { name: string; tokens: number }[] = [] // 各類占用
let ctxMax = 0
async function readContextParts($: any) {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const b = u?.context?.breakdown
    if (!b) return
    ctxMax = b.maxTokens
    ctxParts = b.categories.filter((c: any) => !c.isDeferred && c.tokens > 0).map((c: any) => ({ name: c.name, tokens: c.tokens }))
  } catch {}
}

// ---- 面板代答權限詢問 ----
// 主視窗跳出權限對話框時，引擎同時在背景問 PermissionRequest hook，誰先回答用誰的。
// 這裡等面板按「允許／拒絕」；你在主視窗先回答、工具跑完或這一輪結束，就放手不答。
let waitingFor: string | null = null // 主視窗正在等你什麼：'permission prompt'＝權限對話框（引擎的 session.state）
type ReviewWait ={ id: string; tool: string; text: string; resolve: (v: 'allow' | 'deny' | null) => void }
let reviewWait: ReviewWait | null = null
function releaseReview() {
  const w = reviewWait
  reviewWait = null
  w?.resolve(null)
}

// ---- 方案額度：5 小時、7 天 ----
// 引擎給的是「這個對話最後一次回應」的讀數：額度重置後不會自己歸零，重啟後第一次回應前也是空的。
// 所以每筆讀數記下量到的時間（measuredAt），寫檔時和檔案裡其他對話寫的讀數合併、取最新，
// 已過重置時間的視窗當作歸零，重置時間往後推一個週期。
type Limit = { kind: string; percentUsed: number; resetsAt?: string; measuredAt?: number }
let limits: Limit[] = []
const KINDS = ['five_hour', 'seven_day']
const SPAN: Record<string, number> = { five_hour: 5 * 3600e3, seven_day: 7 * 86400e3 }
const pickLimits = (list: readonly Limit[], measuredAt: number): Limit[] =>
  list.filter(l => KINDS.includes(l.kind)).map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt, measuredAt }))

function freshen(l: Limit, now: number): Limit {
  const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  if (!Number.isFinite(at) || at > now) return l
  const span = SPAN[l.kind] ?? 0
  let next = at
  if (span) while (next <= now) next += span
  return { kind: l.kind, percentUsed: 0, resetsAt: span ? new Date(next).toISOString() : undefined, measuredAt: at }
}

// 自己的讀數＋檔案裡的讀數（各對話共用 limits.json），每個視窗取量到時間最新的那筆
async function mergeLimits($: any, now: number) {
  const dir = await panelDir($)
  let prev: Limit[] = []
  for (const name of ['limits.json', 'tasks.json']) {
    try {
      const data = JSON.parse(await $.fs.read(`${dir}/${name}`))
      if (Array.isArray(data?.limits)) prev.push(...data.limits.filter((l: any) => l && KINDS.includes(l.kind) && typeof l.percentUsed === 'number'))
    } catch {}
  }
  const out: Limit[] = []
  for (const kind of KINDS) {
    const all = [...limits, ...prev].filter(l => l.kind === kind).map(l => freshen(l, now))
    if (all.length) out.push(all.reduce((a, b) => ((b.measuredAt ?? 0) > (a.measuredAt ?? 0) ? b : a)))
  }
  limits = out
  if (out.length) await $.fs.write(`${dir}/limits.json`, JSON.stringify({ limits: out })).catch(() => {})
}

// ---- 面板跟著前景的對話 ----
// 開了好幾個終端機時，面板只顯示 active.json 記的那個對話。
// 終端機切到前景、送出訊息、新開對話時接手；接手的對話 2 分鐘沒心跳就讓出。
const OWNER_TTL = 120_000
async function isOwner($: any, sid: string, now: number) {
  const path = `${await panelDir($)}/active.json`
  let owner: { sid?: string; at?: number } | null = null
  try {
    owner = JSON.parse(await $.fs.read(path))
  } catch {}
  if (owner?.sid && owner.sid !== sid && now - (owner.at ?? 0) < OWNER_TTL) return false
  if (owner?.sid !== sid || now - (owner?.at ?? 0) > 10_000) await $.fs.write(path, JSON.stringify({ sid, at: now })).catch(() => {})
  return true
}
async function claimActive($: any) {
  const sid = await $.session.id().catch(() => '')
  if (!sid) return
  await $.fs.write(`${await panelDir($)}/active.json`, JSON.stringify({ sid, at: await $.clock.now() })).catch(() => {})
  await exportState($, false)
}

async function refreshUsage($: any) {
  const u = await $.session.usage().catch(() => null)
  if (!u) return
  if (u.context?.percent !== undefined) contextPct = u.context.percent
  // 沒有量測時間：當作最舊，檔案裡較新的讀數優先
  if (u.rateLimits?.length && !limits.length) limits = pickLimits(u.rateLimits, 0)
}

// ---- 模型與效能 ----
let model = ''
let effort: string | number | null = null
type ModelRow = { key: string; label: string; value: unknown; options?: readonly string[] }
let modelRows: ModelRow[] = []
let lastSet: { id: string; ok: boolean; deny?: string } | null = null
let lastRequestId = ''
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
let effortOverride: Effort | null = null // null＝跟隨 /model

async function loadEffort($: any) {
  try {
    const v = JSON.parse(await $.fs.read(`${await panelDir($)}/effort.json`)).effort
    effortOverride = EFFORTS.includes(v) ? v : null
  } catch {
    effortOverride = null
  }
}

async function readModelRows($: any) {
  try {
    const rows = await $.config.list()
    modelRows = rows
      .filter((row: any) => row.key === 'model')
      .map((row: any) => ({ key: row.key, label: row.label, value: row.value, options: row.options }))
  } catch {
    modelRows = []
  }
}

// 分割面板寫 request.json，這裡套用後回報結果
async function applyRequest($: any) {
  const path = `${await panelDir($)}/request.json`
  let req: { id: string; key: string; value: unknown } | null = null
  try {
    req = JSON.parse(await $.fs.read(path))
  } catch {
    return
  }
  if (!req || !req.id || req.id === lastRequestId) return
  // 面板的請求只給它正在顯示的對話；舊版面板沒帶 sid 時，交給前景的對話
  const sid = await $.session.id().catch(() => '')
  const target = (req as any).sid
  if (target ? target !== sid : !(await isOwner($, sid, await $.clock.now()))) return
  lastRequestId = req.id
  try {
    if (req.key === '__effort') {
      effortOverride = EFFORTS.includes(req.value as Effort) ? (req.value as Effort) : null
      await $.fs.write(`${await panelDir($)}/effort.json`, JSON.stringify({ effort: effortOverride }))
      if (effortOverride) effort = effortOverride
      lastSet = { id: req.id, ok: true }
    } else if (req.key === 'model') {
      const res = await $.config.set({ key: 'model', value: req.value as any })
      lastSet = { id: req.id, ok: !res.deny, deny: res.deny }
    } else if (req.key === '__command' && (req.value === 'compact' || req.value === 'clear')) {
      // 功能列：壓縮、清除。指令會排到這一輪回應結束後才執行，所以不等它完成
      void $.command.run({ command: req.value }).catch(() => {})
      lastSet = { id: req.id, ok: true }
    } else if (req.key === '__review') {
      // 面板的審核按鈕：只回答目前正在等的那一個詢問
      const v = req.value as { id?: string; answer?: string } | null
      const w = reviewWait
      if (w && v && v.id === w.id && (v.answer === 'allow' || v.answer === 'deny')) {
        reviewWait = null
        w.resolve(v.answer)
        lastSet = { id: req.id, ok: true }
      } else lastSet = { id: req.id, ok: false, deny: '這個審核已經結束' }
    } else if (req.key === '__prompt' && req.value === 'screenshot') {
      // 功能列：截圖驗證（固定的提問文字，不接受面板傳來的任意內容）
      void $.prompt
        .submit({ text: '請用無頭 Chrome 截圖，驗證剛才的畫面改動是否正確，確認後再回報。', asUser: true })
        .catch(() => {})
      lastSet = { id: req.id, ok: true }
    } else {
      lastSet = { id: req.id, ok: false, deny: '不支援的設定' }
    }
  } catch (err: any) {
    lastSet = { id: req.id, ok: false, deny: String(err?.message ?? err) }
  }
  await $.fs.remove(path).catch(() => {})
  await readModelRows($)
  await exportState($, false)
}

// ---- 寫出狀態檔 ----
async function exportState($: any, isTaskChange = true) {
  const items = [...(await read($, tasks)), ...(await read($, todos))]
  const now = await $.clock.now()
  if (isTaskChange || lastTaskAt === 0) lastTaskAt = now
  if (!limits.length || contextPct === null) await refreshUsage($)
  await mergeLimits($, now)
  const sessionId = await $.session.id().catch(() => '')
  showStatus($)
  if (!(await isOwner($, sessionId, now))) return // 別的對話在前景：只更新共用額度，不蓋掉面板
  const body = JSON.stringify({
    updatedAt: lastTaskAt,
    aliveAt: now,
    busy: isBusy,
    phase,
    phaseTool,
    turn,
    lastTurn,
    timeline,
    ctxParts,
    ctxMax,
    checks,
    pending,
    review: reviewWait ? { id: reviewWait.id, tool: reviewWait.tool, text: reviewWait.text } : null,
    waitingFor,
    sessionId,
    context: contextPct,
    model,
    effort,
    effortOverride,
    modelRows,
    lastSet,
    items,
    limits,
  })
  await $.fs.write(`${await panelDir($)}/tasks.json`, body).catch(() => {})
}

// ---- 底部狀態列：一行額度 ----
function showStatus($: any) {
  const NAME: Record<string, string> = { five_hour: '5 小時', seven_day: '本週' }
  const text = limits.map(l => `${NAME[l.kind] ?? l.kind} ${Math.round(l.percentUsed)}%`).join(' · ')
  $.ui.status(text || undefined)
}

// ---- 分割面板程式 ----
// 寫入轉接檔而非複製：面板永遠載入 mod 目錄裡的最新程式，不會停在舊版
async function installViewer($: any) {
  const src = `${$.plugin.root}/viewer/work-panel.mjs`.replace(/\\/g, '/')
  const stub = `#!/usr/bin/env node\n// kiwi mod 轉接檔：由 mod 自動產生，載入最新面板\nimport { pathToFileURL } from 'node:url'\nawait import(pathToFileURL(${JSON.stringify(src)}).href)\n`
  await $.fs.write(`${await panelDir($)}/work-panel.mjs`, stub).catch(() => {})
}
const MANUAL = 'node "$env:USERPROFILE\\.claude\\work-panel\\work-panel.mjs"'
async function openSplit($: any) {
  const viewer = `${await panelDir($)}/work-panel.mjs`.replace(/\//g, '\\')
  const r = await $.process.run(['wt', '-w', '0', 'sp', '-V', '-s', '0.35', 'node', viewer])
  return r.exitCode === 0
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'work-panel', description: '在右側分割終端機開啟工作面板' })
    model = await $.session.model().catch(() => '')
    await loadEffort($)
    await readModelRows($)
    void installViewer($)
    void claimActive($) // 新開的對話＝你現在在這裡
    $.clock.every(30_000, () => void exportState($, false)) // 心跳
    $.clock.every(1_000, () => void applyRequest($))
    return next(e)
  })

  on('command.run', { command: 'work-panel' }, async $ => {
    await installViewer($)
    await exportState($, false)
    if ((await $.env.get('TERM_PROGRAM')) === 'vscode') {
      return { text: `VS Code：按 Ctrl+Shift+5 分割終端機，再輸入\n${MANUAL}` }
    }
    const isOpen = await openSplit($).catch(() => false)
    return { text: isOpen ? '已在右側分割終端機開啟工作面板。' : `無法自動分割，請手動分割終端機後輸入\n${MANUAL}` }
  })

  // 額度、內容用量一有變動就寫出
  on('session.measure', async ($, e, next) => {
    if (e.context?.percent !== undefined) contextPct = e.context.percent
    if (e.rateLimits.length) limits = pickLimits(e.rateLimits, await $.clock.now())
    void exportState($, false)
    return next(e)
  })

  // 每一步回應：記下實際模型與效能；面板有指定效能時套用
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    const step = effortOverride && e.effort !== undefined ? { ...e, effort: effortOverride } : e
    const isChanged = step.model !== model || (step.effort ?? null) !== effort
    model = step.model
    effort = step.effort ?? null
    if (isChanged) void exportState($, false)
    const stream = next(step)
    for await (const chunk of stream) {
      const c = chunk as any
      if (c.kind === 'thinking') setPhase($, 'thinking')
      else if (c.kind === 'text') setPhase($, 'writing')
      else if (c.kind === 'tool' && c.name) setPhase($, ASK_TOOLS.has(c.name) ? 'ask' : 'tool', c.name)
      yield chunk
    }
    return stream.result
  })

  // 權限檢查：只讀結果、原樣傳回，不改變任何決定。
  // 「ask」不一定是等你：自動模式下會交給自動審核，所以這裡只記「審核中」，不切成等你回覆
  on('tool.check', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId && e.tool_use_id) {
      if (result.decision === 'allow') pushCheck({ d: 'direct', tool: e.tool })
      else if (result.decision === 'deny') pushCheck({ d: 'deny', tool: e.tool })
      else {
        pushCheck({ d: 'wait', tool: e.tool, id: e.tool_use_id })
        pending = { tool: e.tool, text: checkText(e.tool, e.input), at: Date.now(), id: e.tool_use_id }
      }
      void exportState($, false)
    }
    return result
  }).catch(($, e, next) => next(e)) // 出錯時照原本的決定，不影響權限

  // 權限對話框跳出時（只有主對話）：等面板按允許／拒絕，沒按就交回原本的流程
  on('classic.PermissionRequest', async ($, e, next) => {
    if ((e as any).agent_id) return next(e)
    releaseReview()
    const tool = String((e as any).tool_name ?? '')
    const id = pending?.id ?? `r${await $.clock.now()}`
    const answer = await new Promise<'allow' | 'deny' | null>(resolve => {
      reviewWait = { id, tool, text: checkText(tool, (e as any).tool_input), resolve }
      void exportState($, false)
    })
    if (reviewWait?.id === id) reviewWait = null
    void exportState($, false)
    if (answer === 'allow') return { decision: { behavior: 'allow' } }
    if (answer === 'deny') return { decision: { behavior: 'deny', message: '在工作面板拒絕了這個操作' } }
    return next(e)
  }).catch(($, e, next) => next(e))

  // 工具執行中：顯示工具名稱；提問類工具＝等你回覆；結束後回到思考
  on('tool.call', async ($, e, next) => {
    if (e.agentId) return next(e)
    setPhase($, ASK_TOOLS.has(e.tool) ? 'ask' : 'tool', e.tool)
    try {
      const ran = await next(e)
      const waiting = checks.findLast(c => c.d === 'wait' && c.id === e.tool_use_id)
      if (waiting) {
        waiting.d = ran.deny !== undefined ? 'deny' : 'reviewed'
        delete waiting.id
        if (pending?.id === e.tool_use_id) pending = null
        void exportState($, false)
      }
      if (turn) {
        turn.tools++
        if (ran.deny !== undefined || ran.isError) turn.errors++
        else if (EDIT_TOOLS.has(e.tool)) turn.edits++
      }
      return ran
    } finally {
      if (reviewWait?.id === e.tool_use_id) releaseReview() // 已在主視窗回答：面板不再代答
      if (isBusy) setPhase($, 'thinking')
    }
  })

  on('prompt.submit', async ($, e, next) => {
    isBusy = true
    timeline = []
    turn = { startedAt: await $.clock.now(), edits: 0, errors: 0, tools: 0 }
    setPhase($, 'thinking')
    void claimActive($) // 在這個終端機送出訊息：面板切過來
    return next(e)
  })

  // 終端機切到前景：面板切過來（終端機不回報焦點時，靠送出訊息切換）
  on('state.set', { plugin: 'engine', key: 'focus' }, ($, e, next) => {
    if ((e as any).value === 'focused') void claimActive($)
    return next(e)
  })

  // 主視窗真的在等你（權限對話框、提問）才記下；自動審核想很久不算
  on('session.state', ($, e, next) => {
    const next_ = e.status === 'waiting' ? (e.waitingFor ?? 'input needed') : null
    if (next_ !== waitingFor) {
      waitingFor = next_
      void exportState($, false)
    }
    return next(e)
  })

  on('session.stop', ($, e, next) => {
    releaseReview()
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    isBusy = false
    releaseReview()
    await readContextParts($)
    if (turn) lastTurn = { ...turn, endedAt: await $.clock.now() }
    turn = null
    setPhase($, 'idle')
    void exportState($, false)
    return next(e)
  })

  // 這個對話的任務：TodoWrite、TaskCreate、TaskUpdate
  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && !ran.isError) {
      const list = (ran.result as any)?.newTodos ?? e.todos ?? []
      await update($, todos, () => list.map((t: any, i: number): Item => ({ id: String(i), text: t.content, status: t.status })))
      await exportState($)
    }
    return ran
  })

  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const ran = await next(e)
    const task = (ran as any).result?.task
    if (ran.deny === undefined && !ran.isError && task?.id) {
      const item: Item = { id: String(task.id), text: task.subject ?? e.subject, status: 'pending' }
      await update($, tasks, list => [...list, item])
      await exportState($)
    }
    return ran
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && !ran.isError) {
      await update($, tasks, list =>
        e.status === 'deleted'
          ? list.filter(t => t.id !== e.taskId)
          : list.map(t => (t.id === e.taskId ? { ...t, text: e.subject ?? t.text, status: (e.status as Item['status']) ?? t.status } : t)),
      )
      await exportState($)
    }
    return ran
  })
}
