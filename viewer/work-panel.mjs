#!/usr/bin/env node
// 工作面板（分割終端機版）：伺服器與 Token 自行更新，任務進度與額度讀 mod 寫出的 tasks.json
import { readFile, readdir, stat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const RESTART = 75
if (!process.env.WORK_PANEL_CHILD) {
  process.on('SIGINT', () => {}) // 交給子程序處理
  await new Promise(() => {
    const run = () => {
      const child = spawn(process.execPath, process.argv.slice(1), {
        stdio: 'inherit',
        env: { ...process.env, WORK_PANEL_CHILD: '1' },
      })
      child.on('exit', code => (code === RESTART ? run() : process.exit(code ?? 0)))
    }
    run()
  })
}

const HOME = homedir()
const TASKS_FILE = join(HOME, '.claude', 'work-panel', 'tasks.json')
const PROJECTS = join(HOME, '.claude', 'projects')
const URL_4301 = 'http://localhost:4301/'

// ---------- 狀態 ----------
let server = null // { isUp, ms, downSince }
let backUntil = 0 // 伺服器恢復提示
let tokens = null // { day, dayOut, week, weekOut }
let items = []
let limits = []
let selfId = '' // 這個對話，預設不列出
let contextPct = null
let phase = 'idle' // idle | thinking | writing | tool | ask
let phaseTool = ''
let turnNow = null // 進行中這一輪 { startedAt, edits, errors, tools }
let lastTurn = null // 上一輪
let timeline = [] // 本輪狀態切換 [{ p, at }]
let checks = [] // 權限檢查 [{ d, tool }]
let ctxParts = [] // 內容占比 [{ name, tokens }]
let ctxMax = 0
let pendingCheck = null // 這個對話等你決定的 { tool, text }
let copyNote = null // 「已複製」提示 { text, until }
let model = ''
let effort = null
let modelRows = []
let effortOverride = null
let lastSet = null
let menu = null // 開著的下拉選單：{ kind: 'model' | 'effort' }
let pendingSet = null // { id, label }
let reviewReq = null // mod 正在等面板回答的權限詢問 { id, tool, text }
let waitingFor // 主視窗在等你什麼（mod 的 session.state）；undefined＝舊版 mod 沒提供
let tasksAt = 0
let aliveAt = 0
let isBusy = false
let isDetail = false
let isMotion = true // m 切換動畫
let hits = [] // 可點區域 { row, from, to, act }

// 動畫狀態
let toast = null // { text, until } 完成提示
let confettiUntil = 0
let plusUntil = 0
let plusCount = 0
let knownDone = null // 已完成項目的 key 集合
const tweens = new Map() // key → 目前顯示值（0–1）

// ---------- 4301 ----------
async function ping() {
  const start = Date.now()
  let isUp = false
  try {
    const r = await fetch(URL_4301, { signal: AbortSignal.timeout(3000) })
    isUp = r.status < 500
  } catch {}
  if (isUp && server && !server.isUp) backUntil = Date.now() + 3000
  server = { isUp, ms: Date.now() - start, downSince: isUp ? null : (server?.downSince ?? Date.now()) }
  draw()
}

// ---------- Token ----------
const cursors = new Map()
const seen = new Set()
const byDay = new Map()
let weekKey = ''
const pad = n => String(n).padStart(2, '0')
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const mondayOf = ms => {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d
}

// 每個對話：專案、標題、最後提問、正在用的工具、任務
const sessions = new Map() // path → state
let isScanned = false // 第一次掃描完成
let scanProgress = 0
function sessionOf(path) {
  let s = sessions.get(path)
  if (!s) {
    const id = path.split(/[\\/]/).pop().replace('.jsonl', '')
    s = {
      id, project: '', title: '', firstPrompt: '', lastPrompt: '', tool: '',
      pending: new Map(), creating: new Map(), tasks: new Map(), todos: [],
      lastAt: 0, isRunning: false, isShown: false, list: [], open: 0, branch: '', needsYou: false, isTurnOpen: false, cwd: '',
    }
    sessions.set(path, s)
  }
  return s
}
const promptText = c => {
  const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join(' ') : ''
  const one = t.replace(/\s+/g, ' ').trim()
  return one.startsWith('<') ? '' : one
}
function readSessionLine(path, row) {
  const s = sessionOf(path)
  if (row.gitBranch && row.gitBranch !== 'HEAD') s.branch = row.gitBranch
  if (row.cwd) {
    s.cwd = row.cwd
    s.project = row.cwd.split(/[\\/]/).filter(Boolean).pop() || row.cwd
  }
  if (row.type === 'custom-title' && row.customTitle) s.title = row.customTitle
  if (row.type === 'last-prompt' && row.lastPrompt) s.lastPrompt = promptText(row.lastPrompt)
  const content = row.message?.content
  if (row.type === 'assistant' && row.message?.stop_reason && !row.isSidechain) {
    s.isTurnOpen = row.message.stop_reason === 'tool_use'
  }
  if (row.type === 'user' && !row.isMeta && !row.isCompactSummary && !row.isSidechain) {
    const t = promptText(content)
    if (t) {
      if (!s.firstPrompt) s.firstPrompt = t
      s.lastPrompt = t
      s.isTurnOpen = true
      award(s.id, Date.parse(row.timestamp), 5)
    }
  }
  if (!Array.isArray(content)) return
  for (const c of content) {
    if (c.type === 'tool_use') {
      s.pending.set(c.id, { name: c.name, at: Date.parse(row.timestamp) || 0 })
      const input = c.input ?? {}
      if (c.name === 'TodoWrite' && Array.isArray(input.todos)) {
        const wasDone = new Set(s.todos.filter(t => t.status === 'completed').map(t => t.text))
        const doneN = input.todos.filter(t => t.status === 'completed' && !wasDone.has(t.content)).length
        if (doneN) award(s.id, Date.parse(row.timestamp), 50 * doneN)
        const ts = Date.parse(row.timestamp) || 0
        const prev = new Map(s.todos.map(t => [t.text, t]))
        s.todos = input.todos.map((t, i) => {
          const p = prev.get(t.content)
          let startedAt = p?.startedAt
          let endedAt = p?.endedAt
          if (t.status === 'in_progress' && !startedAt) startedAt = ts
          if (t.status === 'completed' && !endedAt) {
            endedAt = ts
            if (!startedAt) startedAt = p?.seenAt ?? ts
          }
          return { id: `todo-${i}`, text: t.content, status: t.status, startedAt, endedAt, seenAt: p?.seenAt ?? ts }
        })
      } else if (c.name === 'TaskCreate') {
        s.creating.set(c.id, input.subject ?? '')
      } else if (c.name === 'TaskUpdate' && input.taskId) {
        const t = s.tasks.get(String(input.taskId))
        if (input.status === 'deleted') s.tasks.delete(String(input.taskId))
        else if (t) {
          if (input.status === 'completed' && t.status !== 'completed') award(s.id, Date.parse(row.timestamp), 50)
          const ts = Date.parse(row.timestamp) || 0
          if (input.status === 'in_progress' && !t.startedAt) t.startedAt = ts
          if (input.status === 'completed' && !t.endedAt) {
            t.endedAt = ts
            if (!t.startedAt) t.startedAt = t.createdAt ?? ts
          }
          if (input.status) t.status = input.status
          if (input.subject) t.text = input.subject
        }
      }
    } else if (c.type === 'tool_result') {
      s.pending.delete(c.tool_use_id)
      if (!row.isSidechain) s.isTurnOpen = true
      if (s.creating.has(c.tool_use_id)) {
        const task = row.toolUseResult?.task
        if (task?.id && !c.is_error) {
          s.tasks.set(String(task.id), { id: String(task.id), text: task.subject ?? s.creating.get(c.tool_use_id), status: 'pending', createdAt: Date.parse(row.timestamp) || 0 })
        }
        s.creating.delete(c.tool_use_id)
      }
    }
  }
}
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const st0 = s => s.lastAt
const MARKS = ['"tool_use"', '"tool_result"', '"custom-title"', '"last-prompt"', '"type":"user"']

async function scanFile(path, size) {
  let cur = cursors.get(path) ?? { offset: 0, carry: '' }
  if (size < cur.offset) cur = { offset: 0, carry: '' }
  if (cur.offset >= size) return
  const fh = await open(path, 'r')
  try {
    while (cur.offset < size) {
      const len = Math.min(8 * 1024 * 1024, size - cur.offset)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, cur.offset)
      cur.offset += len
      const lines = (cur.carry + buf.toString('utf8')).split('\n')
      cur.carry = lines.pop() ?? ''
      const isMain = !/[\\/]subagents[\\/]/.test(path)
      for (const line of lines) {
        const hasUsage = line.includes('"usage"')
        const hasSession = isMain && MARKS.some(m => line.includes(m))
        if (!hasUsage && !hasSession) continue
        try {
          const row = JSON.parse(line)
          if (hasSession) readSessionLine(path, row)
          if (!hasUsage) continue
          const u = row.message?.usage
          if (!u || !row.timestamp) continue
          const id = `${row.message.id ?? ''}:${row.requestId ?? ''}`
          if (seen.has(id)) continue
          seen.add(id)
          const k = dayKey(new Date(row.timestamp))
          const slot = byDay.get(k) ?? { all: 0, inp: 0, out: 0, cache: 0 }
          const inp = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
          const cache = u.cache_read_input_tokens ?? 0
          const out = u.output_tokens ?? 0
          slot.all += inp + cache + out
          slot.inp += inp
          slot.cache += cache
          slot.out += out
          byDay.set(k, slot)
        } catch {}
      }
    }
  } finally {
    await fh.close()
  }
  cursors.set(path, cur)
  isCacheDirty = true
}

// ---------- 掃描快取 ----------
const CACHE_FILE = join(HOME, '.claude', 'work-panel', 'cache.json')
const CACHE_VERSION = 3
let isCacheDirty = false
let lastCacheAt = 0
const packSession = s => ({ ...s, pending: [...s.pending], creating: [...s.creating], tasks: [...s.tasks] })
const unpackSession = s => ({ ...s, pending: new Map(s.pending), creating: new Map(s.creating), tasks: new Map(s.tasks) })
function saveCache(isForce = false) {
  if (!isCacheDirty && !isForce) return
  if (!isForce && Date.now() - lastCacheAt < 30_000) return
  try {
    const data = {
      v: CACHE_VERSION,
      weekKey,
      cursors: [...cursors],
      seen: [...seen],
      byDay: [...byDay],
      sessions: [...sessions].map(([p, s]) => [p, packSession(s)]),
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data))
    isCacheDirty = false
    lastCacheAt = Date.now()
  } catch {}
}
function loadCache() {
  try {
    const d = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (d.v !== CACHE_VERSION || d.weekKey !== dayKey(mondayOf(Date.now()))) return
    weekKey = d.weekKey
    for (const [p, c] of d.cursors) cursors.set(p, c)
    for (const id of d.seen) seen.add(id)
    for (const [k, s] of d.byDay) byDay.set(k, s)
    for (const [p, s] of d.sessions) sessions.set(p, unpackSession(s))
    isScanned = true // 先用快取顯示，背景再補讀新內容
  } catch {}
}

let isBusyScan = false
async function scanTokens() {
  if (isBusyScan) return
  isBusyScan = true
  try {
    await scanAll()
    saveCache()
    savePet()
  } finally {
    isBusyScan = false
  }
}
async function scanAll() {
  const now = Date.now()
  const monday = mondayOf(now)
  const wk = dayKey(monday)
  if (wk !== weekKey) {
    weekKey = wk
    cursors.clear()
    seen.clear()
    byDay.clear()
    sessions.clear()
  }
  const since = Math.min(monday.getTime(), now - 30 * 86400e3)
  const files = []
  for (const proj of await readdir(PROJECTS, { withFileTypes: true }).catch(() => [])) {
    if (!proj.isDirectory()) continue
    const dir = join(PROJECTS, proj.name)
    for (const f of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (f.isFile() && f.name.endsWith('.jsonl')) files.push(join(dir, f.name))
      else if (f.isDirectory()) {
        const sub = join(dir, f.name, 'subagents')
        for (const s of await readdir(sub).catch(() => [])) {
          if (s.endsWith('.jsonl')) files.push(join(sub, s))
        }
      }
    }
  }
  let fi = 0
  for (const p of files) {
    fi++
    if (!isScanned) {
      scanProgress = fi / files.length
      draw()
    }
    const st = await stat(p).catch(() => null)
    if (st && st.mtimeMs >= since) {
      await scanFile(p, st.size).catch(() => {})
      const s = sessions.get(p)
      if (s) {
        s.lastAt = st.mtimeMs
        s.isRunning = now - st.mtimeMs < 2 * 60_000 && (s.isTurnOpen || s.pending.size > 0)
      }
    }
  }
  for (const s of sessions.values()) {
    s.list = [...s.tasks.values(), ...s.todos]
    s.open = s.list.filter(t => t.status !== 'completed').length
    const last = [...s.pending.values()].pop()
    s.tool = s.isRunning && last ? last.name : ''
    // 需要你：提問／計畫確認，或 Edit 類工具等超過 45 秒（多半在等權限）
    s.needsYou =
      !!last &&
      now - s.lastAt < 2 * 3600e3 &&
      (ASK_TOOLS.has(last.name) || (EDIT_TOOLS.has(last.name) && now - s.lastAt > 45_000))
    s.title = s.title || s.firstPrompt || `未命名 #${s.id.slice(0, 4)}`
    s.isShown = s.open > 0 || s.isRunning || s.needsYou
  }
  isScanned = true
  const zero = { all: 0, inp: 0, out: 0, cache: 0 }
  const today = byDay.get(dayKey(new Date(now))) ?? zero
  const wkSum = { ...zero }
  for (const [k, s] of byDay) {
    if (k < wk) continue
    for (const f of Object.keys(zero)) wkSum[f] += s[f]
  }
  tokens = { day: today.all, week: wkSum.all, today, wkSum }
  draw()
}


// ---------- 帳號用量：開啟／重啟面板時直接查（和 /usage 同一個來源）----------
// mod 只拿得到「上一次回應」帶回的讀數；這裡用本機登入憑證向帳號查即時用量。
// 憑證只送到 api.anthropic.com、不寫進任何檔案；查不到就沿用 mod 的讀數。
const LIMITS_FILE = join(HOME, '.claude', 'work-panel', 'limits.json')
let liveLimits = [] // 面板自己查到的讀數
function parseUsage(d, at) {
  return ['five_hour', 'seven_day']
    .filter(k => d?.[k] && typeof (d[k].utilization_precise ?? d[k].utilization) === 'number')
    .map(k => ({ kind: k, percentUsed: d[k].utilization_precise ?? d[k].utilization, resetsAt: d[k].resets_at ?? undefined, measuredAt: at }))
}
// 每個視窗取量到時間最新的那筆
function mergeLive(list) {
  const out = []
  for (const kind of ['five_hour', 'seven_day']) {
    const all = [...list, ...liveLimits].filter(l => l.kind === kind)
    if (all.length) out.push(all.reduce((a, b) => ((b.measuredAt ?? 0) > (a.measuredAt ?? 0) ? b : a)))
  }
  return [...out, ...list.filter(l => !['five_hour', 'seven_day'].includes(l.kind))]
}
async function fetchUsage() {
  let c
  try {
    c = JSON.parse(readFileSync(join(HOME, '.claude', '.credentials.json'), 'utf8')).claudeAiOauth
  } catch {}
  if (!c?.accessToken) return
  const note = (text, color) => (actionNote = { text, color, until: Date.now() + 4000 })
  if (c.expiresAt && c.expiresAt < Date.now()) {
    note('登入憑證過期，用量等下次回應更新', C.yellow)
    return draw()
  }
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${c.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) throw new Error(String(r.status))
    const list = parseUsage(await r.json(), Date.now())
    if (!list.length) throw new Error('empty')
    liveLimits = list
    try {
      writeFileSync(LIMITS_FILE, JSON.stringify({ limits: list })) // 給各對話的 mod 一起用
    } catch {}
    limits = mergeLive(limits)
    note('用量已更新', C.green)
  } catch {
    note('用量查詢失敗，顯示上次回應的數字', C.yellow)
  }
  draw()
}

// ---------- 任務 ----------
const keyOf = i => `${i.id}|${i.text}`

async function loadTasks() {
  try {
    const data = JSON.parse(await readFile(TASKS_FILE, 'utf8'))
    const next = data.items ?? []
    const now = Date.now()
    // 切到別的對話：任務清單整個換掉，不算「剛完成」
    const isSwitched = (data.sessionId ?? "") !== selfId
    if (isSwitched) knownDone = null
    const done = new Set(next.filter(i => i.status === 'completed').map(keyOf))
    if (knownDone) {
      const fresh = next.filter(i => i.status === 'completed' && !knownDone.has(keyOf(i)))
      if (fresh.length) {
        toast = { text: fresh[fresh.length - 1].text, until: now + 2500 }
        plusCount = now < plusUntil ? plusCount + fresh.length : fresh.length
        plusUntil = now + 2500
        if (next.length && next.every(i => i.status === 'completed')) confettiUntil = now + 3000
      }
    }
    knownDone = done
    const isChanged =
      isSwitched ||
      data.updatedAt !== tasksAt || (data.aliveAt ?? 0) !== aliveAt || !!data.busy !== isBusy || (data.phase ?? '') !== phase || (data.phaseTool ?? '') !== phaseTool
    tasksAt = data.updatedAt ?? 0
    aliveAt = data.aliveAt ?? data.updatedAt ?? 0
    isBusy = !!data.busy
    items = next
    limits = mergeLive(data.limits ?? [])
    selfId = data.sessionId ?? ''
    if (cwdForGit() !== gitCwd) void readGit()
    phase = data.phase ?? (data.busy ? 'thinking' : 'idle')
    phaseTool = data.phaseTool ?? ''
    turnNow = data.turn ?? null
    lastTurn = data.lastTurn ?? null
    timeline = Array.isArray(data.timeline) ? data.timeline : []
    checks = Array.isArray(data.checks) ? data.checks : []
    ctxParts = Array.isArray(data.ctxParts) ? data.ctxParts : []
    ctxMax = data.ctxMax ?? 0
    pendingCheck = data.pending ?? null
    reviewReq = data.review ?? null
    waitingFor = 'waitingFor' in data ? data.waitingFor : undefined
    contextPct = typeof data.context === 'number' ? data.context : null
    model = data.model ?? ''
    effort = data.effort ?? null
    modelRows = data.modelRows ?? []
    effortOverride = data.effortOverride ?? null
    if (data.lastSet && pendingSet && data.lastSet.id === pendingSet.id) {
      lastSet = { ...data.lastSet, label: pendingSet.label, at: Date.now() }
      pendingSet = null
    }
    if (isChanged) draw()
  } catch {}
}


// ---------- 色彩（macOS 深色） ----------
const ESC = '\x1b['
const FG = (r, g, b) => `${ESC}38;2;${r};${g};${b}m`
const BG = (r, g, b) => `${ESC}48;2;${r};${g};${b}m`
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t))
const paint = (c, s) => `${FG(...c)}${s}${ESC}39m`
const bold = s => `${ESC}1m${s}${ESC}22m`
const C = {
  blue: [10, 132, 255],
  green: [48, 209, 88],
  orange: [255, 159, 10],
  yellow: [255, 214, 10],
  red: [255, 69, 58],
  text: [235, 235, 240],
  label: [152, 152, 157],
  faint: [99, 99, 102],
  groove: [58, 58, 60],
  line2: [92, 92, 98], // 一般框線（啟動時依主題覆寫）
  track: [52, 52, 56], // 進度條底
  purple: [191, 90, 242],
  pink: [255, 55, 95],
  teal: [100, 210, 255],
  claude: [217, 119, 87],
}
// 警示四色：依已用量
const LEVELS = [
  { max: 50, color: C.green, icon: 0 },
  { max: 75, color: C.yellow, icon: 1 },
  { max: 90, color: C.orange, icon: 2 },
  { max: Infinity, color: C.red, icon: 3, isPulse: true },
]
const level = used => LEVELS.find(l => used < l.max)
// 綠 → 黃 → 橘 → 紅 的漸層色
function heat(t) {
  const stops = [C.green, C.yellow, C.orange, C.red]
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(x))
  return mix(stops[i], stops[i + 1], x - i)
}
const label = s => paint(C.label, s)
const faint = s => paint(C.faint, s)

// ---------- 寬度 ----------
const isWide = cp =>
  (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) ||
  EMOJI_WIDE.has(cp)
// 預設以 emoji 呈現、終端機畫成 2 格的符號
const EMOJI_WIDE = new Set([0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3, 0x25fd, 0x25fe, 0x2614, 0x2615, 0x267f, 0x2693, 0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd, 0x2705, 0x270a, 0x270b, 0x2728, 0x274c, 0x274e, 0x2753, 0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b55])
const isZero = cp => (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)
const cw = c => {
  const cp = c.codePointAt(0)
  return isZero(cp) ? 0 : isWide(cp) ? 2 : 1
}
const strip = s => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
const width = s => [...strip(s)].reduce((n, c) => n + cw(c), 0)
function clip(s, w) {
  if (width(s) <= w) return s
  let out = ''
  let n = 0
  for (const c of s) {
    if (n + cw(c) > w - 1) break
    out += c
    n += cw(c)
  }
  return out + '…'
}
const fmt = n =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n)
const hm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
const WEEK = ['日', '一', '二', '三', '四', '五', '六']

// ---------- 圖示 ----------
const U = cp => String.fromCodePoint(cp)
const CONFIG_FILE = join(HOME, '.claude', 'work-panel', 'config.json')
let config = {}
try {
  config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
} catch {}
const isPlain = process.argv.includes('--plain') || process.env.WORK_PANEL_ICONS === 'plain' || config.icons === 'plain'
const THEMES = {
  mac: {
    name: 'macOS',
    box: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' },
    line: [92, 92, 98],
    bar: '▅',
    track: '▅',
    div: '┄',
    cursor: '›',
    title: t => t,
    lv: lv => `Lv.${lv}`,
    score: n => n.toLocaleString(),
    scoreLabel: '今日',
    exp: [110, 160, 255],
    kiwi: { top: [232, 196, 150], bottom: [150, 104, 68], 2: [238, 226, 186], 3: [160, 160, 166], 4: [255, 255, 255], 5: [130, 205, 105] }, // 4＝眼睛 5＝蟲
    titleColor: null,
  },
}
const THEME = THEMES.mac
const I = isPlain
  ? {
      think: '✻', doing: '◐', todo: '○', done: '✓', five: '◷', week: '▦', reset: '↻',
      server: '⌂', alert: '!', token: '∑', clock: '', inp: '⇧', out: '⇩', cache: '▤', quit: '✕', branch: '⎇', model: '◆', effort: '↯',
      level: ['◔', '◑', '◕', '●'], spin: ['◐', '◓', '◑', '◒'],
    }
  : {
      think: U(0xf0674), // sparkles
      doing: U(0xf0996), // progress_clock
      todo: U(0xf0130), // checkbox_blank_circle_outline
      done: U(0xf05e0), // check_circle
      five: U(0xf051f), // timer_sand
      week: U(0xf0a33), // calendar_week
      reset: U(0xf0450), // refresh
      server: U(0xf048b), // server
      alert: U(0xf0026), // alert
      token: U(0xf062b), // sigma
      inp: U(0xf0552), // upload
      out: U(0xf01da), // download
      cache: U(0xf0328), // layers
      clock: U(0xf0150), // clock_outline
      quit: U(0xf0156), // close
      branch: U(0xe725), // git_branch
      model: U(0xf06a9), // robot
      effort: U(0xf140b), // lightning
      icons: U(0xf0674), // sparkles
      level: [U(0xf0a9f), U(0xf0aa1), U(0xf0aa3), U(0xf0aa5)], // circle_slice 2/4/6/8
      spin: [U(0xf0a9f), U(0xf0aa1), U(0xf0aa3), U(0xf0aa5)],
    }


// ---------- 動畫工具 ----------
let frame = 0
const SPIN = I.spin
const pulse = (period = 1600) => (Math.sin((Date.now() / period) * Math.PI * 2) + 1) / 2
function tween(key, target) {
  if (!isMotion) {
    tweens.set(key, target)
    return target
  }
  const cur = tweens.get(key) ?? 0
  const next = Math.abs(target - cur) < 0.004 ? target : cur + (target - cur) * 0.3
  tweens.set(key, next)
  return next
}


// 相對時間
function ago(ms) {
  const m = Math.floor(ms / 60000)
  if (m < 1) return '剛剛'
  if (m < 60) return `${m} 分鐘前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小時前`
  const d = Math.floor(h / 24)
  if (d === 1) return '昨天'
  if (d < 30) return `${d} 天前`
  return `${Math.floor(d / 30)} 個月前`
}

// ---------- 視窗 ----------
let lastAnimating = false

// repo 名稱：往上找 .git 的根目錄；不是 git 專案就用資料夾名稱（結果快取）
const repoCache = new Map()
function repoOf(cwd) {
  if (!cwd) return ''
  if (repoCache.has(cwd)) return repoCache.get(cwd)
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  let name = parts[parts.length - 1] || cwd
  for (let i = parts.length; i > 0; i--) {
    const dir = (/^[a-z]:$/i.test(parts[0]) ? '' : '/') + parts.slice(0, i).join('/')
    try {
      if (existsSync(join(dir, '.git'))) {
        name = parts[i - 1]
        break
      }
    } catch {}
  }
  repoCache.set(cwd, name)
  return name
}

// 專案 · 標題：先截斷純文字再上色
function nameLine(project, title, w, isBold) {
  const plain = clip(`${project} · ${title}`, w)
  const cut = plain.indexOf(' · ')
  if (cut < 0) return paint(C.label, plain)
  const t = plain.slice(cut + 3)
  return paint(C.label, plain.slice(0, cut)) + ' ' + faint('·') + ' ' + paint(C.text, isBold ? bold(t) : t)
}

function tag(color, text) {
  const bgc = mix(color, [24, 24, 26], 0.72)
  const fgc = mix(color, [255, 255, 255], 0.25)
  return `${BG(...bgc)}${FG(...fgc)}${bold(` ${text} `)}${ESC}39m${ESC}49m`
}

// /model 的選項名稱：opus → Opus、opus[1m] → Opus · 1M、opusplan → Opus 規劃
const KNOWN_VERSION = { opus: '5.5', sonnet: '5.5', haiku: '5.5', fable: '5.2' }
function versionOf(family) {
  const cur = String(model).match(/(opus|sonnet|haiku|fable)[-_ ]?(\d+)(?:[-.](\d+))?/i)
  if (cur && cur[1].toLowerCase() === family) return cur[2] + (cur[3] ? '.' + cur[3] : '')
  return KNOWN_VERSION[family] ?? ''
}
function aliasName(o) {
  const cap = s => s[0].toUpperCase() + s.slice(1)
  if (o === 'default') return '預設'
  if (o === 'best') return '最佳'
  if (o === 'opusplan') return `Opus ${versionOf('opus')} 規劃模式`
  const m = String(o).match(/^([a-z]+)(\[1m\])?$/i)
  if (!m) return String(o)
  const fam = m[1].toLowerCase()
  return `${cap(fam)} ${versionOf(fam)}`.trim() + (m[2] ? ' · 1M' : '')
}

// claude-opus-5-5 → Opus 5.5
function prettyModel(id) {
  if (!id) return '—'
  const m = String(id).match(/(opus|sonnet|haiku|fable)[-_ ]?(\d+)(?:[-.](\d+))?/i)
  if (!m) return aliasName(id)
  return m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() + ' ' + m[2] + (m[3] ? '.' + m[3] : '')
}
const EFFORT_NAME = { low: '低', medium: '中', high: '高', xhigh: '極高', max: '最高' }
const findRow = kind => modelRows.find(r => (kind === 'effort' ? /^effort/i.test(r.key) : r.key === 'model'))
let armed = null // 等待第二次確認的按鈕 { key, until }
let actionNote = null // 功能列提示 { text, color, until }
function sendAction(key, value, text) {
  const id = String(Date.now())
  try {
    writeFileSync(join(HOME, '.claude', 'work-panel', 'request.json'), JSON.stringify({ id, key, value, sid: selfId }))
    actionNote = { text, color: C.green, until: Date.now() + 3000 }
  } catch {
    actionNote = { text: '送出失敗', color: C.red, until: Date.now() + 3000 }
  }
}
// 功能分頁：對話、驗證、面板；記住上次停留的分頁
const FUNC_TABS = [
  ["chat", "對話"],
  ["check", "驗證"],
  ["panel", "面板"],
]
let funcTab = FUNC_TABS.some(([k]) => k === config.funcTab) ? config.funcTab : "chat"
function setFuncTab(key) {
  funcTab = key
  armed = null
  try {
    const c = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))
    writeFileSync(CONFIG_FILE, JSON.stringify({ ...c, funcTab: key }))
  } catch {}
}
function runAction(key) {
  const now = Date.now()
  if (key === "restart") return restart()
  if (key === "motion") {
    isMotion = !isMotion
    actionNote = { text: isMotion ? "動態已開啟" : "動態已關閉", color: C.green, until: now + 2000 }
    return
  }
  if (key === "quit") {
    if (armed?.key === "quit" && now < armed.until) return quit()
    armed = { key, until: now + 3000 }
    actionNote = null
    return
  }
  if (key === 'open') {
    // 直接用預設瀏覽器開，不經過 Claude
    if (!process.env.WORK_PANEL_TEST_INPUT) spawn('cmd', ['/c', 'start', '', 'http://localhost:4301/'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    actionNote = { text: '已開啟 4301', color: C.green, until: now + 3000 }
  } else if (key === 'shot') sendAction('__prompt', 'screenshot', '已送出截圖驗證')
  else if (key === 'compact' || key === 'clear') {
    // 第一次按：變紅等確認；3 秒內再按才執行
    if (armed?.key === key && now < armed.until) {
      armed = null
      sendAction('__command', key, key === 'compact' ? '已排入壓縮，回應結束後執行' : '已排入清除，回應結束後執行')
    } else {
      armed = { key, until: now + 3000 }
      actionNote = null
    }
  }
}

function requestSet(kind, value) {
  const r = kind === 'effort' ? { key: '__effort' } : findRow(kind)
  if (!r) return
  const id = String(Date.now())
  pendingSet = { id, label: kind === 'effort' ? (value === 'follow' ? '效能跟隨 /model' : `效能 ${EFFORT_NAME[value] ?? value}`) : aliasName(value) }
  lastSet = null
  try {
    writeFileSync(join(HOME, '.claude', 'work-panel', 'request.json'), JSON.stringify({ id, key: r.key, value, sid: selfId }))
  } catch {}
}

// 下拉選單的項目與目前值
const EFFORT_OPTS = ['follow', 'low', 'medium', 'high', 'xhigh', 'max']
function menuItems(kind) {
  return kind === 'model' ? (findRow('model')?.options ?? []) : kind === 'effort' ? EFFORT_OPTS : []
}
function menuCurrent(kind) {
  return kind === 'model' ? String(findRow('model')?.value ?? '') : effortOverride ?? 'follow'
}
function openMenu(kind) {
  if (menu?.kind === kind) return (menu = null)
  const items = menuItems(kind)
  menu = { kind, sel: Math.max(0, items.indexOf(menuCurrent(kind))) }
}
// 鍵盤操作選單：↑↓ 移動、Enter 選定、數字鍵直接選、Esc 關閉
function menuKey(k) {
  if (!menu) return false
  const items = menuItems(menu.kind)
  if (!items.length) return false
  if (k === '\x1b[A') menu.sel = (menu.sel - 1 + items.length) % items.length
  else if (k === '\x1b[B') menu.sel = (menu.sel + 1) % items.length
  else if (k === '\r' || k === '\n' || k === ' ') {
    requestSet(menu.kind, items[menu.sel])
    menu = null
  } else if (/^[1-9]$/.test(k) && Number(k) <= items.length) {
    requestSet(menu.kind, items[Number(k) - 1])
    menu = null
  } else return false
  return true
}

const SPANS = [60e3, 120e3, 300e3, 600e3, 1200e3, 1800e3, 3600e3]
const niceSpan = ms => SPANS.find(s => s >= ms) ?? Math.ceil(ms / 3600e3) * 3600e3
const PHASE_COLOR = { thinking: [255, 159, 10], writing: [48, 209, 88], tool: [10, 132, 255], ask: [255, 214, 10] }

function copyResume(id, label) {
  const cmd = `claude --resume ${id}`
  try {
    // 測試模式不動到真的剪貼簿
    if (!process.env.WORK_PANEL_TEST_INPUT) {
      const p = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      p.stdin.end(cmd)
    }
    copyNote = { text: `已複製：${label}`, until: Date.now() + 2500 }
  } catch {
    copyNote = { text: '無法複製', until: Date.now() + 2500 }
  }
}

const CTX_KIND = [
  [/mcp/i, 'MCP', [191, 90, 242]],
  [/system prompt/i, '系統', [142, 142, 160]],
  [/tool/i, '工具', [10, 132, 255]],
  [/memory/i, '記憶', [100, 210, 255]],
  [/agent/i, '代理', [255, 55, 95]],
  [/skill/i, '技能', [255, 214, 10]],
  [/message/i, '訊息', [255, 159, 10]],
]
const ctxKind = name => {
  const k = CTX_KIND.find(([re]) => re.test(name))
  return k ? { label: k[1], color: k[2] } : { label: '其他', color: [152, 152, 157] }
}

function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

// 倒數只留最大單位：3h、6d、45m
function shortLeft(ms) {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m >= 1440) return `${Math.floor(m / 1440)}d`
  if (m >= 60) return `${Math.floor(m / 60)}h`
  return `${m}m`
}

const BAR = THEME.bar // 進度條已填滿的字元
const TRACK = THEME.track // 未填滿的字元
C.line2 = THEME.line
const BAR_MAX = 16 // 進度條最長幾格

// 漸層色塊進度條：█ 依位置綠→黃→橘→紅，▌ 半格精度，┃ 標時間進度
function blockBar(ratio, w, marker) {
  const n = Math.max(0, Math.min(w, ratio * w))
  const full = Math.floor(n)
  const half = n - full >= 0.5 && full < w
  const at = marker === null || marker === undefined ? -1 : Math.min(w - 1, Math.round(marker * (w - 1)))
  let s = ''
  for (let k = 0; k < w; k++) {
    const col = heat(k / Math.max(1, w - 1))
    if (k < full) s += paint(col, BAR)
    else if (k === full && half) s += paint(mix(col, C.track, 0.5), BAR)
    else s += paint(C.track, TRACK)
  }
  return s
}
// 任務分段色塊：完成綠、進行中黃、待辦深灰
function segBlocks(done, doing, total, w) {
  if (!total) return ''
  const a = Math.round((done / total) * w)
  const b = Math.min(w - a, Math.max(doing ? 1 : 0, Math.round((doing / total) * w)))
  return paint(C.green, BAR.repeat(a)) + paint(C.yellow, BAR.repeat(b)) + paint(C.track, TRACK.repeat(w - a - b))
}

// ---------- 電子寵物：櫻丸美系（原創角色） ----------
const PET_FILE = join(HOME, '.claude', 'work-panel', 'pet.json')
const STAGES = [
  { min: 1, name: '小雛鳥' },
  { min: 5, name: '毛球雛鳥' },
  { min: 15, name: '小奇異鳥' },
  { min: 30, name: '成鳥' },
]
// ---------- 奇異鳥（原創，點字外框線）：依階段、動作、影格產生像素輪廓 ----------
const KIWI_H = 20 // 5 行 × 4 像素
// 階段參數：身體半徑、頭半徑、嘴長、嘴的彎度
const KIWI_STAGE = [
  { rx: 5, ry: 4.2, hr: 2.5, beak: 2, curve: 0, fluffy: true }, // 小雛鳥
  { rx: 6.5, ry: 5.2, hr: 2.8, beak: 3, curve: 0, fluffy: true },
  { rx: 9, ry: 6, hr: 3.2, beak: 6, curve: 0.04 },
  { rx: 11.5, ry: 6.8, hr: 3.7, beak: 9.5, curve: 0.06 },
]
function kiwiGrid(stage, pose, f) {
  const W = 44
  const g = Array.from({ length: KIWI_H }, () => Array(W).fill(0)) // 1＝填色區（算輪廓用）
  const line = Array.from({ length: KIWI_H }, () => Array(W).fill(0)) // 直接畫的線
  const fillEllipse = (cx, cy, rx, ry) => {
    for (let y = 0; y < KIWI_H; y++) for (let x = 0; x < W; x++) if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) g[y][x] = 1
  }
  const dot = (x, y, part = 1) => {
    x = Math.round(x)
    y = Math.round(y)
    if (x >= 0 && x < W && y >= 0 && y < KIWI_H) line[y][x] = part
  }
  const seg = (x1, y1, x2, y2, bend = 0, part = 1) => {
    const n = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) * 2 + 1
    for (let i = 0; i <= n; i++) {
      const t = i / n
      dot(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t + bend * Math.sin(Math.PI * t) * n * 0.5, part)
    }
  }
  const ground = KIWI_H - 1
  {
    const p = KIWI_STAGE[stage]
    const legH = stage === 1 ? 2 : 3
    const by = ground - legH - p.ry + 0.5
    if (pose === 'front') {
      // 正面：身體、頭在上方中間、兩眼、短嘴朝下
      const cx = p.rx + 2
      fillEllipse(cx, by, p.rx * 0.72, p.ry)
      fillEllipse(cx, by - p.ry + 0.5, p.hr, p.hr * 0.9)
      seg(cx, by - p.ry + 1.5, cx, by - p.ry + 1.5 + Math.min(4, p.beak * 0.5), 0, 2)
      for (const s of [-1, 1]) seg(cx + s * 2, by + p.ry - 0.5, cx + s * 2.5, ground, 0, 3)
    } else {
      const bx = p.rx + 1
      // 身體
      fillEllipse(bx, by, p.rx, p.ry)
      // 頭：走路在前上方；歪頭時上下擺；啄地時往前下壓
      let hx = bx + p.rx * 0.78
      let hy = by - p.ry * 0.5
      if (pose === 'tilt') hy += f % 2 ? -1 : 1
      if (pose === 'peck') {
        hx = bx + p.rx * 0.95
        hy = by + (f === 1 ? p.ry * 0.55 : p.ry * 0.1)
      }
      fillEllipse(hx, hy, p.hr, p.hr * 0.95)
      // 嘴：從頭前方伸出；啄地時往下指向地面
      const bx0 = hx + p.hr * 0.8
      const by0 = hy + p.hr * 0.3
      const angle = pose === 'peck' ? (f === 1 ? 1.2 : 0.9) : pose === 'tilt' ? 0.35 + (f % 2) * 0.2 : 0.45
      const len = pose === 'peck' && f === 1 ? Math.min(p.beak, ground - by0) / Math.sin(angle) : p.beak
      seg(bx0, by0, bx0 + Math.cos(angle) * len, Math.min(ground, by0 + Math.sin(angle) * len), p.curve, 2)
      // 腳：走路時前後交替，腳掌朝前
      const step = pose === 'walk' ? (f % 2 ? 1.5 : -1.5) : 0
      for (const [lx, s] of [[bx - 2, step], [bx + 2, -step]]) {
        seg(lx, by + p.ry - 0.5, lx + s, ground, 0, 3)
        dot(lx + s + 1, ground, 3)
      }
      // 雛鳥的毛邊：上半部輪廓往外多一點
      if (p.fluffy) for (let a = 3.3; a < 6.1; a += 0.42) dot(bx + Math.cos(a) * (p.rx + 1), by + Math.sin(a) * (p.ry + 1))
    }
  }
  // 填色區只留輪廓，再疊上線條；眼睛另外點
  const out = Array.from({ length: KIWI_H }, (_, y) =>
    g[y].map((v, x) => line[y][x] || (v && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => !g[y + dy]?.[x + dx]) ? 1 : 0)),
  )
  // 裁掉右邊空白
  let maxX = 0
  for (const r of out) r.forEach((v, x) => v && (maxX = Math.max(maxX, x)))
  return out.map(r => r.slice(0, maxX + 2))
}
// 眼睛位置（給疊點用）：回傳相對座標
function kiwiEye(stage, pose, f) {
  const p = KIWI_STAGE[stage]
  const legH = stage === 1 ? 2 : 3
  const by = KIWI_H - 1 - legH - p.ry + 0.5
  if (pose === 'front') {
    const cx = p.rx + 2
    const hy = by - p.ry + 0.5
    return [[Math.round(cx - 1.3), Math.round(hy - 0.5)], [Math.round(cx + 1.3), Math.round(hy - 0.5)]]
  }
  const bx = p.rx + 1
  let hx = bx + p.rx * 0.78
  let hy = by - p.ry * 0.5
  if (pose === 'tilt') hy += f % 2 ? -1 : 1
  if (pose === 'peck') {
    hx = bx + p.rx * 0.95
    hy = by + (f === 1 ? p.ry * 0.55 : p.ry * 0.1)
  }
  return [[Math.round(hx + p.hr * 0.25), Math.round(hy - p.hr * 0.25)]]
}
const KIWI_FRAMES = { walk: 2, tilt: 2, peck: 3, front: 1 }
// 點字：每格 2×4 像素
const BRAILLE_BITS = [[0, 0, 0x01], [0, 1, 0x02], [0, 2, 0x04], [1, 0, 0x08], [1, 1, 0x10], [1, 2, 0x20], [0, 3, 0x40], [1, 3, 0x80]]
function brailleCells(grid, cols) {
  // 回傳每格 { ch, part }；part 取該格點數最多的部位；有眼睛（4）的格子只畫眼睛，才不會把外框也染成眼睛色
  const rows = []
  for (let y = 0; y < grid.length; y += 4) {
    const row = []
    for (let c = 0; c < cols; c++) {
      let bits = 0
      let eyeBits = 0
      const count = [0, 0, 0, 0, 0, 0]
      for (const [dx, dy, b] of BRAILLE_BITS) {
        const v = grid[y + dy]?.[c * 2 + dx]
        if (v) {
          bits |= b
          count[v]++
          if (v === 4) eyeBits |= b
        }
      }
      if (eyeBits) bits = eyeBits
      const part = eyeBits ? 4 : count.indexOf(Math.max(...count.slice(1)), 1)
      row.push(bits ? { ch: String.fromCodePoint(0x2800 + bits), part } : null)
    }
    rows.push(row)
  }
  return rows
}

let pet = null
let petSaveAt = 0
let isPetDirty = false
let petFx = null // { kind: 'plus' | 'levelup' | 'evolve', text, until }

const todayKey = () => dayKey(new Date())
function loadPet() {
  try {
    pet = JSON.parse(readFileSync(PET_FILE, 'utf8'))
  } catch {
    pet = null
  }
  if (!pet || typeof pet.exp !== 'number') {
    // 第一次：從小雛鳥開始，不回溯過去的紀錄
    pet = { name: '櫻丸美系', exp: 0, today: 0, day: todayKey(), startedAt: Date.now(), marks: {} }
    isPetDirty = true
  }
  // 名字以 config.json 的 petName 為準（改名只要改設定檔，不會被存檔蓋回）
  if (config.petName && pet.name !== config.petName) {
    pet.name = config.petName
    isPetDirty = true
  }
}
function savePet(isForce = false) {
  if (!pet || (!isPetDirty && !isForce)) return
  if (!isForce && Date.now() - petSaveAt < 2000) return
  try {
    writeFileSync(PET_FILE, JSON.stringify(pet))
    isPetDirty = false
    petSaveAt = Date.now()
  } catch {}
}
// 等級：升到下一級需要 100 × 目前等級
function levelOf(exp) {
  let lv = 1
  let need = 100
  let left = exp
  while (left >= need) {
    left -= need
    lv++
    need = 100 * lv
  }
  return { lv, cur: left, need }
}
const stageOf = lv => STAGES.reduce((i, s, k) => (lv >= s.min ? k : i), 0)

// 加分：每個對話只算比上次更新的事件，避免重複
function award(sessionId, ts, points) {
  if (!pet || !ts) return
  const mark = Math.max(pet.marks[sessionId] ?? 0, pet.startedAt)
  if (ts <= mark) return
  pet.marks[sessionId] = ts
  if (pet.day !== todayKey()) {
    pet.day = todayKey()
    pet.today = 0
  }
  const before = levelOf(pet.exp).lv
  pet.exp += points
  pet.today += points
  isPetDirty = true
  const after = levelOf(pet.exp).lv
  const now = Date.now()
  if (stageOf(after) > stageOf(before)) petFx = { kind: 'evolve', text: '進化！', until: now + 3000 }
  else if (after > before) petFx = { kind: 'levelup', text: 'LEVEL UP!', until: now + 2000 }
  else if (points >= 50) petFx = { kind: 'plus', text: `+${points} 完成`, until: now + 1500 }
}

// ---------- 互動：戳一下、思考計時 ----------
const walk = { x: 6, dir: 1, at: 0 } // 怪獸位置（像素）與方向
let pokes = [] // 最近被戳的時間
let pokeFx = null // { kind: 'jump' | 'angry', at, until }
let grab = null // 抓起：{ at, x, y, x0, y0, left, dx, isHeld, dir }（x、y 是終端機座標）
let dropFx = null // 放下：{ at }
let bug = null // 地上的蟲：{ x（像素）, at, dir, eatAt }
let fedAt = 0
let petTouchAt = 0 // 最後一次放下或餵食；之後 10 秒鳥不跟時間軸走
const HOLD_MS = 300 // 按住超過這個時間就算抓起
let busySince = 0
let wasBusy = false

function poke() {
  const now = Date.now()
  if (pokeFx?.kind === 'angry' && now < pokeFx.until) return // 生氣中不理你
  pokes = pokes.filter(t => now - t < 4000)
  pokes.push(now)
  if (pokes.length >= 5) {
    // 連戳 5 次：生氣，轉身快步走開
    pokeFx = { kind: 'angry', at: now, until: now + 3000 }
    walk.dir = -walk.dir
    pokes = []
  } else pokeFx = { kind: 'jump', at: now, until: now + 700 }
}
// 寵物螢幕的滑鼠：點鳥＝戳一下；按住鳥＝抓起來拖移，放開＝放下；點空白處＝放一隻蟲
function petMouse(b, x, y, isDown) {
  const now = Date.now()
  if (grab) {
    if (isDown && b === 32) {
      if (x !== grab.x) grab.dir = x > grab.x ? 1 : -1
      if (x !== grab.x0 || y !== grab.y0) grab.isHeld = true
      grab.x = x
      grab.y = y
    } else if (!isDown) {
      if (grab.isHeld || now - grab.at >= HOLD_MS) {
        dropFx = { at: now }
        petTouchAt = now
      } else poke()
      walk.at = now
      grab = null
    }
    return true
  }
  if (b !== 0 || !isDown) return false
  const h = hits.find(h => h.pet && h.row === y && x >= h.from && x <= h.to)
  if (!h) return false
  if (x >= h.pet.sFrom && x <= h.pet.sTo) grab = { at: now, x, y, x0: x, y0: y, left: h.pet.left, dx: (x - h.pet.left) * 2 - walk.x, isHeld: false, dir: 0 }
  else if (!bug?.eatAt) bug = { x: (x - h.pet.left) * 2 + 1, at: now }
  return true
}

// ---------- Git 狀態（面板顯示的那個對話的專案資料夾；找不到才用面板啟動的資料夾；只讀取） ----------
let git = null // { branch, upstream, ahead, behind, staged, modified, untracked, conflicts, files, last, op } | { none: true }
let gitBase = { key: '', paths: new Set(), head: 0 } // 這一輪開始時的 Git 狀態（判斷這一輪有沒有改檔）
let gitAt = 0 // 上次讀 Git 的時間
let gitCwd = '' // 目前讀的資料夾
const cwdForGit = () => [...sessions.values()].find(s => s.id === selfId)?.cwd || process.cwd()
const runGit = args =>
  new Promise(resolve => {
    execFile('git', args, { cwd: gitCwd || process.cwd(), timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) =>
      resolve(err ? null : String(out)),
    )
  })
async function readGit() {
  gitAt = Date.now()
  gitCwd = cwdForGit()
  const out = await runGit(['status', '--porcelain=v2', '--branch'])
  if (out === null) {
    git = { none: true }
    draw()
    return
  }
  const g = { branch: '', upstream: '', ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicts: 0, files: [], last: null, op: '' }
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) g.branch = line.slice(14)
    else if (line.startsWith('# branch.upstream ')) g.upstream = line.slice(18)
    else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+) -(\d+)/)
      if (m) [g.ahead, g.behind] = [Number(m[1]), Number(m[2])]
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const parts = line.split(' ')
      const xy = parts[1]
      if (xy[0] !== '.') g.staged++
      if (xy[1] !== '.') g.modified++
      const path = (line.startsWith('2 ') ? parts.slice(9).join(' ').split('\t')[0] : parts.slice(8).join(' '))
      g.files.push({ mark: xy[0] !== '.' ? '●' : '~', path })
    } else if (line.startsWith('u ')) {
      g.conflicts++
      g.files.push({ mark: '!', path: line.split(' ').slice(10).join(' ') })
    } else if (line.startsWith('? ')) {
      g.untracked++
      g.files.push({ mark: '+', path: line.slice(2) })
    }
  }
  // 進行到一半的操作：rebase、merge、cherry-pick
  const dir = (await runGit(['rev-parse', '--absolute-git-dir']))?.trim()
  if (dir) {
    const { existsSync } = await import('node:fs')
    if (existsSync(join(dir, 'rebase-merge')) || existsSync(join(dir, 'rebase-apply'))) g.op = 'rebase'
    else if (existsSync(join(dir, 'MERGE_HEAD'))) g.op = 'merge'
    else if (existsSync(join(dir, 'CHERRY_PICK_HEAD'))) g.op = 'cherry-pick'
  }
  const root = (await runGit(['rev-parse', '--show-toplevel']))?.trim()
  if (root)
    await Promise.all(
      g.files.slice(0, 300).map(async f => {
        try {
          f.mtime = (await stat(join(root, f.path))).mtimeMs
        } catch {}
      }),
    )
  const log = await runGit(['log', '-1', '--format=%s%x09%ct'])
  if (log) {
    const [subject, ct] = log.trim().split('\t')
    g.last = { subject, at: Number(ct) * 1000 }
  }
  git = g
  draw()
}

// ---------- 奇異鳥（原創）點字細線版：圓身小頭、外框線、內部不填色、20 像素高（5 行 × 4 點） ----------
const KB_H = 20
// 部位：1 身體外框 2 嘴 3 腳 4 眼睛（框內直立兩點、亮白色）
// opt：squash（＞0 壓扁、＜0 拉長，底部貼地）、blink（閉眼）、ruffle（抖毛，值是影格）
function kiwiFineGrid(pose, f, opt = {}) {
  const W = 40
  const { squash = 0, blink = false, ruffle = null } = opt
  let g = Array.from({ length: KB_H }, () => Array(W).fill(0))
  const put = (x, y, part) => {
    x = Math.round(x)
    y = Math.round(y)
    if (x >= 0 && x < W && y >= 0 && y < KB_H) g[y][x] = part
  }
  const ellipse = (cx, cy, rx, ry, part) => {
    for (let y = 0; y < KB_H; y++) for (let x = 0; x < W; x++) if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) g[y][x] = part
  }
  // 線段：bend＞0 往下彎
  const line = (x1, y1, x2, y2, part, bend = 0) => {
    const n = Math.ceil(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) * 2) + 1
    for (let i = 0; i <= n; i++) {
      const t = i / n
      put(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t + bend * Math.sin(Math.PI * t), part)
    }
  }
  const ground = KB_H - 1
  const bottom = 16.9 // 身體底部（壓扁、拉長時固定）
  const isFront = pose === 'front'
  // 身體：接近圓形；壓扁時變寬變矮
  const rx0 = isFront ? 7.2 : 8.2
  const ry0 = isFront ? 6 : 6.4
  const rx = rx0 * (1 + 0.14 * squash)
  const ry = ry0 * (1 - 0.16 * squash)
  const cx = isFront ? 9 : 9.5
  const cy = bottom - ry
  const top = cy - ry
  ellipse(cx, cy, rx, ry, 1)
  if (!isFront) ellipse(cx - 2.2, cy - 0.9, rx * 0.72, ry * 0.98, 1) // 側面：背部最高點偏後（後高前低的梨形）
  // 抖毛：上半圈外緣多一圈毛點，左右交替
  const fluff = []
  if (ruffle !== null)
    for (let a = Math.PI * 1.08 + (ruffle % 2) * 0.22; a < Math.PI * 1.95; a += 0.44) fluff.push([cx + Math.cos(a) * (rx + 1.2), cy + Math.sin(a) * (ry + 1.2)])
  if (isFront) {
    // 正面：小頭在圓身正上方，兩眼、短嘴朝下
    const hy = top + 0.2
    ellipse(cx, hy, 3.4, 2.8, 1)
    const ey = Math.round(hy - 0.8)
    // 兩眼各是直立兩點，各自落在獨立的點字格
    g = kiwiOutline(g, blink ? [] : [-1, 1].flatMap(s => [[cx + s, ey], [cx + s, ey + 1]]))
    line(cx, hy + 1.4, cx, hy + 3.6, 2)
    for (const [x, y] of fluff) put(x, y, 1)
    for (const s of [-1, 1]) {
      line(cx + s * 2.5, bottom, cx + s * 2.5, ground, 3)
      put(cx + s * 3.5, ground, 3)
    }
    return g.map(r => r.slice(0, 19))
  }
  // 側面（面向右）：頭壓低、往前伸，和身體連成斜坡
  let hx = cx + rx * 0.9
  let hy = cy - ry * 0.42
  if (pose === 'tilt') hy += f % 2 ? -0.6 : 0.5
  if (pose === 'peck') {
    hx = cx + rx * 0.9
    hy = f === 1 ? cy + 1.5 : cy - 1.5
  }
  ellipse(hx, hy, 2.8, 2.5, 1)
  // 眼睛：2×2 實心點，四周留空，和細線外框分得開
  const ex = Math.round(hx)
  const ey = Math.round(hy)
  g = kiwiOutline(g, blink ? [] : [[ex, ey], [ex + 1, ey], [ex, ey + 1], [ex + 1, ey + 1]]) // 先描身體外框，再疊上嘴、腳
  // 嘴：細長、約 50° 朝下、微微下彎，嘴尖接近地面；啄地時直指地面
  const bx0 = hx + 2.4
  const by0 = hy + 1
  const tip =
    pose === 'peck' ? [bx0 + (f === 1 ? 2.5 : 4.5), f === 1 ? ground : by0 + 5.5] : pose === 'tilt' ? [bx0 + 5, by0 + (f % 2 ? 4.5 : 6)] : [bx0 + 4.8, by0 + 6.2]
  line(bx0, by0, tip[0], tip[1], 2, pose === 'peck' ? 0 : 0.5)
  for (const [x, y] of fluff) put(x, y, 1)
  // 腳：短短兩條，走路時前後交替，腳掌朝前
  const step = pose === 'walk' ? (f % 2 ? 1 : -1) : 0
  for (const [lx, s] of [[cx - 2.5, step], [cx + 2, -step]]) {
    line(lx, bottom, lx + s, ground, 3)
    line(lx + s, ground, lx + s + 1.5, ground, 3)
  }
  // 裁掉右邊空白
  let maxX = 0
  for (const r of g) r.forEach((v, x) => v && (maxX = Math.max(maxX, x)))
  return g.map(r => r.slice(0, maxX + 2))
}
let peckTipCache = null
function peckTip() {
  if (peckTipCache) return peckTipCache
  const g = kiwiFineGrid('peck', 1)
  let tip = 0
  g.forEach(r => r.forEach((v, x) => v === 2 && (tip = Math.max(tip, x))))
  return (peckTipCache = { w: g[0].length, tip })
}
// 外框版：身體只留外緣一圈（內部不填色），嘴、腳另外疊上；眼睛標成部位 4
function kiwiOutline(g, eyes) {
  const isEye = (x, y) => eyes.some(([ex, ey]) => ex === x && ey === y)
  const inBody = (x, y) => g[y]?.[x] === 1 || isEye(x, y)
  return g.map((r, y) =>
    r.map((v, x) => {
      if (isEye(x, y)) return 4
      if (v !== 1) return v
      const edge = !inBody(x - 1, y) || !inBody(x + 1, y) || !inBody(x, y - 1) || !inBody(x, y + 1)
      return edge ? 1 : 0
    }),
  )
}

function draw() {
  frame++
  hits = []
  const cols = Math.max(24, process.stdout.columns || Number(process.env.COLUMNS) || 40)
  const H = process.stdout.rows || Number(process.env.LINES) || 30
  const WW = cols
  const pad = 2
  const P = ' '.repeat(pad)
  const inner = WW - pad * 2 // 框內可用寬度
  const now = Date.now()
  const isOffline = !aliveAt || now - aliveAt > 2 * 60_000
  let isAnimating = false

  // ── 列與圓角框
  const rows = []
  const TITLE_MARK = '' // 框外標題列的記號
  const markRows = (from, mark) => {
    for (let k = from; k < rows.length; k++) rows[k] = mark + rows[k]
  }
  let lcdRange = null // 液晶螢幕所在列 [開始, 結束)
  let box = null // 目前開著的框：{ color }
  const row = (text, _bg, hit) => {
    if (hit) for (const h of [].concat(hit)) hits.push({ row: rows.length + 1, ...h })
    if (box) {
      let t = text.startsWith(P) ? text.slice(pad) : text
      if (width(t) > inner) t = clip(strip(t), inner)
      rows.push(paint(box.color, THEME.box.v) + ' ' + t + ' '.repeat(Math.max(0, inner - width(t))) + ' ' + paint(box.color, THEME.box.v))
    } else rows.push(text)
  }
  const blank = () => row('')
  let isAfterBox = false
  // 框外標題：title 可以是純文字或已上色的字串
  const openBox = (title, color = C.line2, isRich = false) => {
    const tColor = color === C.line2 ? (THEME.titleColor ?? C.label) : color
    const deco = THEME.titleColor ? paint(THEME.titleColor, '✦ ') : ''
    if (title) rows.push(TITLE_MARK + ' ' + deco + (isRich ? title : paint(tColor, bold(THEME.title(title)))))
    else if (isAfterBox) rows.push('')
    rows.push(paint(color, THEME.box.tl + THEME.box.h.repeat(Math.max(0, WW - 2)) + THEME.box.tr))
    box = { color }
  }
  const closeBox = () => {
    rows.push(paint(box.color, THEME.box.bl + THEME.box.h.repeat(Math.max(0, WW - 2)) + THEME.box.br))
    box = null
    isAfterBox = true
  }
  const spread = (left, right, w = inner) => left + ' '.repeat(Math.max(1, w - width(left) - width(right))) + right

  // ── 資料
  const NAME = { five_hour: '5 小時', seven_day: '本週' }
  const SPAN = { five_hour: 5 * 3600e3, seven_day: 7 * 86400e3 }
  const lim = limits.map(l => {
    // 已過重置時間：視窗已重置，用量當作 0，重置時間往後推一個週期（等下一次回應帶來新讀數）
    let resetAt = l.resetsAt ? Date.parse(l.resetsAt) : null
    let pct = l.percentUsed
    if (resetAt && resetAt <= now) {
      pct = 0
      if (SPAN[l.kind]) while (resetAt <= now) resetAt += SPAN[l.kind]
      else resetAt = null
    }
    const used = Math.max(0, Math.min(100, pct))
    const elapsed = resetAt && SPAN[l.kind] ? Math.max(0, Math.min(1, 1 - (resetAt - now) / SPAN[l.kind])) : null
    return {
      ...l,
      used,
      name: NAME[l.kind] ?? l.kind,
      lv: level(used),
      left: resetAt ? resetAt - now : null,
      elapsed,
      isAhead: elapsed !== null && used / 100 > elapsed + 0.05,
    }
  })
  const visible = [...sessions.values()].filter(s => s.isShown && (config.showSelf || s.id !== selfId))
  const staleN = visible.filter(s => !s.isRunning && s.open > 0 && now - s.lastAt > 14 * 86400e3).length
  const askN = visible.filter(s => s.needsYou).length
  // 主視窗真的跳出權限對話框（mod 回報）；舊版 mod 沒有這個訊號時，審核超過 10 秒才推測是
  const isPermPrompt = waitingFor !== undefined ? waitingFor === 'permission prompt' : !!pendingCheck && now - (pendingCheck.at ?? now) >= 10_000

  // ── 角色框：生命值、經驗值，下方是奇異鳥（點字三色外框線，5 行高）
  {
    const gold = [255, 204, 0]
    const five = lim.find(l => l.kind === 'five_hour')
    const hp = five ? Math.round(100 - five.used) : null
    const { lv, cur, need } = levelOf(pet?.exp ?? 0)
    const stage = 3 // 固定成鳥造型（不再依經驗值進化）
    const fx = petFx && now < petFx.until && petFx.kind === 'plus' ? petFx : null // 只留完成任務的提示，不顯示升級、進化
    if (fx) isAnimating = true
    const lastActive = Math.max(aliveAt || 0, ...[...sessions.values()].map(s => s.lastAt || 0))

    // 忙碌計時（切換思考／撰寫／工具時不歸零）
    if (isBusy && !wasBusy) busySince = now
    wasBusy = isBusy
    const busySec = isBusy ? Math.floor((now - busySince) / 1000) : 0
    const ph = isBusy ? phase || 'thinking' : 'idle'

    // 心情：暈倒 > 特效 > 生氣 > 需要你 > 模型階段 > 疲累 > 睡覺 > 閒置
    const angry = pokeFx?.kind === 'angry' && now < pokeFx.until
    const angryAge = angry ? now - pokeFx.at : 0
    const isStomp = angry && angryAge < 1200 // 生氣前 1.2 秒：原地跺腳、左右抖，之後轉身快步走開
    const jumping = pokeFx?.kind === 'jump' && now < pokeFx.until
    const isUsedUp = lim.some(l => Math.round(l.used) >= 100) // 5 小時或本週額度任一用滿
    let mood = 'idle'
    if (hp === 0 || isUsedUp) mood = 'faint'
    else if (fx) mood = 'happy'
    else if (angry) mood = 'angry'
    else if (askN || ph === 'ask') mood = 'ask'
    else if (isBusy) mood = ph // thinking | writing | tool
    else if (hp !== null && hp < 20) mood = 'tired'
    else if (now - lastActive > 10 * 60_000) mood = 'sleep'

    // 抓起、放下、餵食
    const isHeld = !!grab && (grab.isHeld || now - grab.at >= HOLD_MS)
    const dropT = dropFx ? (now - dropFx.at) / 400 : 1
    if (dropT >= 1) dropFx = null
    let feed = null // 'walk' 走向蟲 | 'eat' 啄食
    if (bug && !isHeld && !dropFx && !['faint', 'ask', 'angry'].includes(mood) && now - bug.at > 400) {
      if (!bug.eatAt) feed = 'walk'
      else if (now - bug.eatAt < 1000) feed = 'eat'
      else {
        bug = null
        fedAt = now
        petTouchAt = now
        pokeFx = { kind: 'jump', at: now, until: now + 700 } // 吃完開心跳一下、冒愛心
      }
    }
    const isFed = now - fedAt < 1500

    // 閒置小動作（電子雞式）：偶爾啄地、轉過來看你、抖毛；醒著時偶爾眨眼
    const isIdle = mood === 'idle'
    const isLook = isIdle && isMotion && now % 17000 < 1000
    const isRuffle = isIdle && isMotion && !isLook && now % 23000 < 500
    const idlePeck = isIdle && !isLook && now % 9000 < 1500
    const isBlink = mood === 'sleep' || (isMotion && mood !== 'faint' && now % 4300 < 150)

    // 動作：撰寫＝快走；思考＝停下歪頭；工具＝原地啄地；等你＝轉正面；閒置＝慢走、偶爾啄一下
    let pose = 'walk'
    if (mood === 'thinking' || mood === 'sleep') pose = 'tilt'
    else if (mood === 'tool' || idlePeck) pose = 'peck'
    else if (mood === 'ask' || isLook) pose = 'front'
    if (isHeld || feed === 'walk') pose = 'walk' // 抓著時腳亂踢
    else if (feed === 'eat') pose = 'peck'
    const SPEED = isHeld ? 100 : feed ? 150 : angry ? 120 : mood === 'writing' ? 150 : mood === 'tired' ? 900 : mood === 'tool' ? 260 : 420
    const isWalking = isMotion && pose === 'walk' && mood !== 'faint' && !isStomp && !isHeld && !feed
    const step = Math.floor(now / SPEED)
    const nFrames = KIWI_FRAMES[pose]
    const fi = isHeld || feed || (isMotion && mood !== 'faint' && mood !== 'sleep') ? step % nFrames : 0

    // 彈跳：戳一下＝壓扁→拉長彈起→落地再壓一下；完成任務＝連跳兩下；睡覺＝呼吸起伏；等你＝原地小跳
    let squash = 0
    let lift = 0
    if (isMotion) {
      const hop = t => {
        // 一次跳躍（t 0→1）：起跳前壓扁、空中拉長、落地壓扁
        if (t < 0.18) squash = 1
        else if (t < 0.78) {
          squash = -0.45
          lift = Math.round(Math.sin(((t - 0.18) / 0.6) * Math.PI) * 3)
        } else squash = 0.7 * (1 - (t - 0.78) / 0.22)
      }
      if (mood === 'happy') hop(((now - (fx.until - 1500)) / 750) % 1)
      else if (jumping) hop((now - pokeFx.at) / 700)
      else if (mood === 'sleep') squash = Math.sin((now / 3000) * 2 * Math.PI) * 0.3
      else if (mood === 'ask') {
        const t = (now % 900) / 900
        lift = t < 0.35 ? Math.round(Math.sin((t / 0.35) * Math.PI) * 2) : 0
      }
    }
    if (isHeld) {
      lift = 3 // 離地、身體被拉長
      squash = -0.3
    } else if (dropFx && isMotion) {
      // 放下：先落地，再壓扁回彈
      if (dropT < 0.35) lift = Math.round(3 * (1 - dropT / 0.35))
      else squash = 0.9 * (1 - (dropT - 0.35) / 0.65)
    }
    let grid = kiwiFineGrid(pose, fi, { squash, blink: isBlink, ruffle: isRuffle ? Math.floor(now / 125) : null })
    const spriteW = grid[0].length

    // 走路（像素座標）
    const screenW = inner
    const pxW = screenW * 2
    const range = Math.max(2, pxW - spriteW - 4)
    const tlStart = turnNow?.startedAt ?? null
    const isLinked = isBusy && tlStart && timeline.length > 0 && !grab && !bug && now - petTouchAt > 10_000
    if (!walk.at) walk.at = now
    if (isHeld) {
      walk.x = Math.round((grab.x - grab.left) * 2 - grab.dx)
      if (grab.dir) walk.dir = grab.dir
      walk.at = now
    } else if (feed === 'walk') {
      // 走到嘴尖碰得到蟲的位置（用啄地姿勢的嘴尖算）
      bug.dir ??= bug.x > walk.x + spriteW / 2 ? 1 : -1
      walk.dir = bug.dir
      const { w, tip } = peckTip()
      const target = bug.dir > 0 ? bug.x - tip : bug.x - (w - 1 - tip)
      while (now - walk.at >= SPEED) {
        walk.at += SPEED
        if (Math.abs(walk.x - target) > 1) walk.x += Math.sign(target - walk.x) * 2
      }
      if (Math.abs(walk.x - target) <= 1 || (target < 0 && walk.x <= 0) || (target > range && walk.x >= range)) bug.eatAt = now
    } else if (feed === 'eat') walk.at = now
    else if (isLinked) {
      const span = niceSpan(now - tlStart)
      // 跟著時間軸；離得遠（剛被拖走）就每格 2 像素慢慢走回去，不瞬間跳過去
      const target = Math.round(((now - tlStart) / span) * range)
      walk.x += Math.max(-2, Math.min(2, target - walk.x))
      walk.dir = 1
      walk.at = now
    } else if (isWalking) {
      while (now - walk.at >= SPEED) {
        walk.at += SPEED
        if (Math.random() < 0.04 && !angry) walk.dir = -walk.dir
        walk.x += walk.dir * 2
        if (walk.x <= 0 || walk.x >= range) {
          walk.x = Math.max(0, Math.min(range, walk.x))
          walk.dir = -walk.dir
        }
      }
    } else walk.at = now
    walk.x = Math.max(0, Math.min(range, walk.x - (walk.x % 2)))
    if (isMotion || grab || bug || dropFx) isAnimating = true

    // 方向：往左走時鏡射（正面不鏡射）；暈倒時上下翻
    const facingLeft = pose !== 'front' && walk.dir < 0
    if (facingLeft) grid = grid.map(r => [...r].reverse())
    if (mood === 'faint') grid = [...grid].reverse()
    const shakeX = isStomp && isMotion ? (step % 2 ? 1 : -1) : 0 // 生氣時左右抖

    // 畫到畫布（每格 2×4 點）
    const SKY = 4 // 上方多一行天空（原本 HP 列的位置），整體高度不變
    const H20 = KB_H + SKY // 6 行 × 每格 4 點
    const canvas = Array.from({ length: H20 }, () => Array(pxW).fill(0))
    if (bug) {
      // 蟲：從上方掉到地上，扭來扭去；被啄時一節一節變短
      const gy = Math.round(Math.min(1, (now - bug.at) / 400) * (H20 - 1))
      const len = bug.eatAt ? Math.max(1, 3 - Math.floor((now - bug.eatAt) / 340)) : 3
      const wig = isMotion ? Math.floor(now / 250) % 2 : 0
      for (let i = 0; i < len; i++) {
        const y = gy - ((i + wig) % 2)
        const x = bug.x - 1 + i
        if (y >= 0 && x >= 0 && x < pxW) canvas[y][x] = 5
      }
    }
    grid.forEach((r, py) => {
      const y = py - lift + SKY
      r.forEach((v, px) => {
        const x = walk.x + px + shakeX
        if (v && y >= 0 && y < H20 && x >= 0 && x < pxW) canvas[y][x] = v
      })
    })
    const cells = brailleCells(canvas, screenW)

    // 疊字：頭上符號、右上角狀態
    const overlay = new Map()
    const put = (r, c, text, color) => {
      let col = c
      for (const ch of text) {
        const w = isWide(ch.codePointAt(0)) ? 2 : 1
        if (r >= 0 && col >= 0 && col + w <= screenW) overlay.set(`${r},${col}`, { ch, color })
        col += w
      }
    }
    const spriteCol = Math.floor(walk.x / 2)
    const spriteCols = Math.ceil((walk.x + spriteW) / 2) - spriteCol
    let status = ''
    if (isHeld) status = '抓起來了！'
    else if (isFed) status = '好吃！'
    else if (feed === 'walk') status = '有蟲！'
    else if (fx) status = fx.text
    else if (angry) status = '生氣了'
    else if (mood === 'thinking') status = `思考 ${busySec}s`
    else if (mood === 'writing') status = `撰寫 ${busySec}s`
    else if (mood === 'tool') status = `${clip(phaseTool || '工具', 12)} ${busySec}s`
    else if (mood === 'ask') status = '需要你'
    else if (mood === 'tired') status = '好累…'
    else if (mood === 'faint') status = '暈倒了'
    else if (mood === 'sleep') status = '睡著了'
    // 符號放在頭的旁邊，不蓋到鳥；右邊會撞到狀態文字時改放左邊
    const statusFrom = status ? screenW - width(status) - 1 : screenW
    const sideCol = text => {
      const w = width(text)
      const right = spriteCol + spriteCols
      const left = spriteCol - w
      const isRightOk = right + w < statusFrom
      return facingLeft ? (left >= 0 || !isRightOk ? left : right) : isRightOk || left < 0 ? right : left
    }
    // 往上飄的符號：t 0→1 從頭旁往上一行，到頂後消失
    const float = (t, ch, color, at) => {
      if (t < 0 || t >= 1) return
      put(1 - Math.floor(t * 2), at, ch, color)
    }
    if (isHeld) put(0, sideCol('!'), '!', C.text)
    else if (!isMotion) {
      // 減少動態：只顯示靜態符號
      const still = { angry: '!!', thinking: '…', ask: '!', tired: ';', sleep: 'z', faint: '×', happy: '★' }[mood] ?? (jumping ? '♥' : '')
      if (still) put(0, sideCol(still), still, mood === 'ask' ? C.yellow : mood === 'angry' ? C.red : C.label)
    } else if (mood === 'faint') {
      // 暈倒：頭邊星星繞圈
      const ring = [[0, 0], [0, 1], [1, 2], [2, 1], [2, 0], [1, -1]]
      const k = Math.floor(now / 160) % ring.length
      const at = sideCol('✦')
      for (const [i, ch] of [[0, '✦'], [3, '·']]) {
        const [r, dc] = ring[(k + i) % ring.length]
        put(r + 3, at + dc, ch, i ? C.label : C.yellow)
      }
    } else if (mood === 'happy') {
      // 完成任務：★ 一顆接一顆往上飄
      const t = (now - (fx.until - 1500)) / 1500
      const at = sideCol('★ ★')
      float(t * 1.6, '★', [255, 204, 0], at)
      float(t * 1.6 - 0.6, '★', [255, 204, 0], at + 2)
    } else if (jumping) {
      float((now - pokeFx.at) / 700, '♥', C.pink, sideCol('♥')) // 戳一下：飄出愛心
    } else if (angry) {
      put(0, sideCol('!!'), isMotion && isStomp && step % 2 ? ' !!' : '!!', C.red)
    } else if (mood === 'thinking') {
      const dots = '...'.slice(0, Math.floor(now / 400) % 4) // 一點一點出現
      put(0, sideCol('...'), dots.padEnd(3), C.label)
    } else if (mood === 'ask') {
      if (Math.floor(now / 400) % 2 === 0) put(0, sideCol('!'), '!', C.yellow) // 閃爍
    } else if (mood === 'sleep') {
      // z → Z 往上飄
      const t = (now % 2400) / 2400
      const at = sideCol('z')
      put(t < 0.5 ? 1 : 0, at + (t < 0.5 ? 0 : 1), t < 0.5 ? 'z' : 'Z', C.label)
    } else if (mood === 'tired') put(0, sideCol(';'), ';', C.label)
    if (status) put(0, screenW - width(status) - 1, status, mood === 'ask' ? C.yellow : C.label)

    // 三色：身體外框由上到下暖亮棕→深棕漸層（24-bit）、嘴淡象牙黃、腳淡灰；等你回覆整隻黃、暈倒整隻灰
    const PART = THEME.kiwi
    const tint = mood === 'ask' ? C.yellow : mood === 'faint' ? C.faint : null
    let timelineRow = null
    {
      // 進行中用本輪；結束後保留上一輪，直到下一輪開始
      const start = isBusy ? tlStart : lastTurn?.startedAt
      const end = isBusy ? now : lastTurn?.endedAt
      if (start && end && timeline.length) {
        const span = niceSpan(end - start)
        const tag = span >= 3600e3 ? `${span / 3600e3}h` : `${span / 60e3}m`
        const barCols = Math.max(4, screenW - width(tag) - 1) // 右端留給刻度
        let s = ''
        for (let c = 0; c < barCols; c++) {
          const t = start + ((c + 0.5) / barCols) * span
          if (t > end) {
            s += paint(C.track, '·')
            continue
          }
          let p = timeline[0].p
          for (const e of timeline) if (e.at <= t) p = e.p
          s += paint(PHASE_COLOR[p] ?? C.faint, '▬')
        }
        timelineRow = s + ' ' + faint(tag)
      }
    }
    const lcdRows = cells.map((row, r) => {
      let s = ''
      for (let c = 0; c < screenW; c++) {
        const o = overlay.get(`${r},${c}`)
        if (o) {
          s += FG(...o.color) + bold(o.ch)
          if (isWide(o.ch.codePointAt(0))) c++
          continue
        }
        const cell = row[c]
        s += cell ? FG(...(cell.part === 5 ? PART[5] : cell.part === 4 && mood !== 'faint' ? PART[4] : tint ?? (cell.part === 3 || cell.part === 2 ? PART[cell.part] : mix(PART.top, PART.bottom, Math.max(0, r - 1) / Math.max(1, cells.length - 2))))) + cell.ch : ' '
      }
      return s + `${ESC}39m`
    })

    // ---- 資訊 ----
    const barW = Math.min(BAR_MAX, Math.max(6, inner - 28))
    const expFill = Math.round((cur / need) * barW)
    const expBar = paint(THEME.exp, BAR.repeat(expFill)) + paint(C.track, TRACK.repeat(barW - expFill))

    const frameColor = fx?.kind === 'levelup' || fx?.kind === 'evolve' ? mix(gold, C.line2, isMotion ? pulse(400) : 0) : C.line2
    const title = `${paint(C.text, bold(pet?.name ?? '櫻丸美系'))}`
    // 寵物框：框外標題，框內是寵物螢幕
    const petFrom = rows.length
    openBox(title, frameColor, true)
    // 寵物螢幕（可收起）：點奇異鳥＝戳一下，左右各多 1 欄容錯
    lcdRange = [rows.length]
    for (const l of lcdRows) row(l, null, { from: 3, to: 2 + screenW, pet: { left: 3, sFrom: 2 + spriteCol, sTo: 3 + spriteCol + spriteCols } })
    if (timelineRow) row(timelineRow)
    lcdRange.push(rows.length)
    closeBox()
    markRows(petFrom, '')
  }

  // ── 注意（警示色，有事才出現）
  {
    const alerts = []
    // 權限審核超過 10 秒才提醒（10 秒內多半是自動審核）
    if (isPermPrompt) {
      const tool = reviewReq?.tool ?? pendingCheck?.tool ?? '工具'
      alerts.push({ color: C.yellow, text: paint(C.yellow, bold(`● 權限等你確認 · ${tool}`)) + label(reviewReq ? ' 可在下方功能區回答' : ' 請到主視窗回答') })
    }
    if (askN) alerts.push({ color: C.yellow, text: paint(C.yellow, bold(`● ${askN} 個對話在等你回覆`)) })
    if (server && !server.isUp) {
      const min = server.downSince ? Math.floor((now - server.downSince) / 60000) : 0
      const dot = isMotion ? mix([140, 40, 34], [255, 120, 110], pulse()) : C.red
      alerts.push({ color: C.red, text: paint(dot, I.server) + ' ' + paint(C.text, `4301 中斷${min > 0 ? ` ${min} 分` : ''}`) })
      if (isMotion) isAnimating = true
    } else if (now < backUntil) {
      alerts.push({ color: C.green, text: paint(C.green, `${I.server} 4301 恢復`) })
      isAnimating = true
    }
    for (const l of lim.filter(l => l.used >= 75)) {
      const iconCol = l.lv.isPulse && isMotion ? mix(mix(l.lv.color, [0, 0, 0], 0.5), l.lv.color, pulse(1400)) : l.lv.color
      if (l.lv.isPulse && isMotion) isAnimating = true
      alerts.push({
        color: l.lv.color,
        text: paint(iconCol, I.level[l.lv.icon]) + ' ' + paint(C.text, bold(`${l.name} 額度 ${Math.round(l.used)}%`)) + (l.isAhead ? paint(C.orange, ' 用太快') : ''),
      })
    }
    if (contextPct !== null && contextPct >= 80) {
      const lv = level(contextPct)
      alerts.push({ color: lv.color, text: paint(lv.color, I.level[lv.icon]) + ' ' + paint(C.text, bold(`這個對話 ${Math.round(contextPct)}%`)) + label(' 快滿，將自動壓縮') })
    }
    if (git && !git.none && (git.conflicts || git.op)) alerts.push({ color: C.red, text: paint(C.red, bold(`● Git ${git.op ? `${git.op} 進行到一半` : `有 ${git.conflicts} 個衝突`}`)) })
    if (staleN) alerts.push({ color: C.pink, text: paint(C.pink, `● ${staleN} 個對話超過 14 天沒動`) })
    if (alerts.length) {
      // 框色取最嚴重：紅 > 橘 > 黃 > 粉紅 > 綠
      const rank = c => [C.red, C.orange, C.yellow, C.pink, C.green].indexOf(c)
      const top = alerts.map(a => a.color).sort((a, b) => rank(a) - rank(b))[0]
      openBox('注意', top)
      for (const a of alerts) row(a.text)
      closeBox()
    }
  }

  // 用量框先畫好量高度，再把剩下的空間給任務框
  const usageMark = rows.length
  const hitMark = hits.length
  const wasAfterBox = isAfterBox
  isAfterBox = true
    // ── 用量：額度漸層色塊＋Token
    {
      openBox('用量')
      // 模型（/model）＋效能
      {
        const mRow = findRow('model')
        const mTxt = `${paint(C.purple, I.model)} ${paint(C.text, bold(prettyModel(model)))}${mRow ? ' ' + faint(menu?.kind === 'model' ? '▴' : '▾') : ''}`
        const eVal = effort === null ? '預設' : EFFORT_NAME[effort] ?? String(effort)
        const EFFORT_LEVEL = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 }
        const eLv = EFFORT_LEVEL[effort] ?? 0
        const eGauge = eLv ? paint(C.orange, '▮'.repeat(eLv)) + paint(C.track, '▯'.repeat(5 - eLv)) + ' ' : ''
        const eTxt = `${paint(C.orange, I.effort)} ${label('效能')} ${eGauge}${paint(C.text, bold(eVal))}${effortOverride ? '' : faint(' 跟隨')} ${faint(menu?.kind === 'effort' ? '▴' : '▾')}`
        let note = ''
        if (pendingSet) note = label('  切換中…')
        else if (lastSet && now - lastSet.at < 5000) note = lastSet.ok ? paint(C.green, `  ✓ ${lastSet.label}`) : paint(C.red, '  切換失敗')
        if (pendingSet || (lastSet && now - lastSet.at < 5000)) isAnimating = true
        const ex = 3 + width(mTxt) + 3
        const toggleMenu = openMenu
        row(mTxt + '   ' + eTxt + note, null, [
          ...(mRow ? [{ from: 3, to: 3 + width(mTxt) - 1, act: () => toggleMenu('model') }] : []),
          { from: ex, to: ex + width(eTxt) - 1, act: () => toggleMenu('effort') },
        ])
        const opts = menu ? menuItems(menu.kind) : []
        if (menu && opts.length) {
          const cur = menuCurrent(menu.kind)
          opts.forEach((o, idx) => {
            const isOn = o === cur
            const isSel = idx === menu.sel
            const key = idx < 9 ? faint(`${idx + 1}`) : ' '
            const name = menu.kind === 'model' ? aliasName(o) : o === 'follow' ? '跟隨 /model' : `${EFFORT_NAME[o]}  ${faint(o)}`
            const body = `${isSel ? paint(C.blue, THEME.cursor) : ' '} ${key} ${isOn ? paint(C.blue, '✓') : ' '} ${isOn || isSel ? paint(C.text, bold(name)) : paint(C.text, name)}`
            const line = isSel ? BG(...C.track) + body + ' '.repeat(Math.max(0, inner - width(body))) + `${ESC}49m` : body
            row(line, null, {
              from: 1,
              to: WW,
              act: () => {
                requestSet(menu.kind, o)
                menu = null
              },
            })
          })
          row(`      ${faint('↑↓ 選擇 · Enter 確定 · Esc 取消')}`, null, { from: 1, to: WW, act: () => (menu = null) })
        }
        row(faint(THEME.div.repeat(inner)))
      }
      for (const l of lim) {
        const shown = tween(`limit-${l.kind}`, l.used / 100)
        if (shown !== l.used / 100) isAnimating = true
        const pct = paint(l.lv.color, bold(`${String(Math.round(l.used)).padStart(3)}%`)) + (l.isAhead ? paint(C.orange, '⇡') : ' ')
        const reset = label(`  ${I.reset} ${l.left !== null ? shortLeft(l.left).padStart(3) : '  —'}`)
        const tail = ` ${pct}${reset}`
        const nameW = 7 // 「5 小時」「本週」的欄寬
        const barW = Math.max(6, Math.min(BAR_MAX, inner - nameW - width(tail) - 1))
        row(spread(label(l.name), blockBar(shown, barW, l.elapsed) + tail))
      }
      // 內容占比圖：展開時畫在用量框的下半部（「∑ 今 · 週」開關列下方）
      const ctxChart = () => {
        if (!(ctxParts.length && ctxMax)) return
          // 合併同類，去掉剩餘空間、保留區（畫成淡點）
          const parts = new Map()
          for (const p of ctxParts) {
            if (/free|buffer|autocompact/i.test(p.name)) continue
            const k = ctxKind(p.name)
            const cur = parts.get(k.label) ?? { ...k, tokens: 0 }
            cur.tokens += p.tokens
            parts.set(k.label, cur)
          }
          const list = [...parts.values()].sort((a, b) => b.tokens - a.tokens)
          const segW = inner - 2
          let s = ''
          let used = 0
          for (const p of list) {
            const n = Math.round((p.tokens / ctxMax) * segW)
            s += paint(p.color, '▮'.repeat(Math.max(0, Math.min(n, segW - used))))
            used = Math.min(segW, used + n)
          }
          s += paint(C.track, '·'.repeat(segW - used))
          row('  ' + s)
          // 圖例：依占比排序，寬度不夠就換第二行
          const items = list.map(p => `${paint(p.color, '▮')} ${label(p.label)} ${faint(`${Math.max(1, Math.round((p.tokens / ctxMax) * 100))}%`)}`)
          let line = ''
          const lines = []
          for (const it of items) {
            if (width(line) + width(it) + 2 > inner - 2 && line) {
              lines.push(line)
              line = ''
            }
            line += (line ? '  ' : '') + it
          }
          if (line) lines.push(line)
          for (const l of lines.slice(0, 2)) row('  ' + l)
      }
      if (contextPct !== null) {
        const used = Math.max(0, Math.min(100, contextPct))
        const shown = tween('context', used / 100)
        if (shown !== used / 100) isAnimating = true
        const lv = level(used)
        // 跟額度列同寬：百分比後面補到「⇡  ↻ 99h」的寬度
        // 跟額度列的 tail 同一個公式：「 100%」＋1 格（⇡ 位置）＋「  ↻ 99h」
        const limitTailW = width(` 100%`) + 1 + width(`  ${I.reset} ${"99h"}`)
        const pctTxt = ` ${paint(lv.color, bold(`${String(Math.round(used)).padStart(3)}%`))}`
        const tail = pctTxt + ' '.repeat(Math.max(0, limitTailW - width(pctTxt)))
        const barW = Math.max(6, Math.min(BAR_MAX, inner - 7 - width(tail) - 1))
        row(spread(label('內容'), blockBar(shown, barW, null) + tail))
      }
      if (tokens) {
        row(faint(THEME.div.repeat(inner)))
        const toggle = paint(C.blue, isDetail ? '▴ 收合' : '▾ 詳細')
        row(spread(`${paint(C.purple, I.token)} ${label('今')} ${faint(fmt(tokens.day))} ${faint('·')} ${label('週')} ${faint(fmt(tokens.week))}`, toggle), null, {
          from: 1,
          to: WW,
          act: () => (isDetail = !isDetail),
        })
      }
      if (isDetail) ctxChart()
      closeBox()
    }


  // ── 功能：審核（固定最上方）＋分頁：對話（壓縮、清除）、驗證（4301、截圖）、面板（重啟、離開、動態）
  {
    const funcFrom = rows.length
    openBox('功能')
    const chip = (text, color, bg = C.track) => `${BG(...bg)}${paint(color, bold(` ${text} `))}${ESC}49m`
    const isArmed = key => armed?.key === key && now < armed.until
    if (armed && now < armed.until) isAnimating = true
    const ctxHigh = contextPct !== null && contextPct >= 80
    const ALL = {
      chat: [
        ['compact', isArmed('compact') ? '再按一次確認' : '⟲ 壓縮', isArmed('compact') ? C.red : ctxHigh ? C.orange : C.text],
        ['clear', isArmed('clear') ? '再按一次確認' : `${I.quit} 清除`, isArmed('clear') ? C.red : C.label],
      ],
      check: [
        ['open', `${I.server} 開啟 4301`, C.blue],
        ['shot', '◎ 截圖驗證', C.text],
      ],
      panel: [
        ['restart', `${I.reset} 重啟`, C.blue],
        ['quit', isArmed('quit') ? '再按一次確認' : `${I.quit} 離開`, isArmed('quit') ? C.red : C.label],
        ['motion', `◐ 動態 ${isMotion ? '開' : '關'}`, isMotion ? C.text : C.label],
      ],
    }
    const btns = ALL[funcTab]
    const GAP = 2
    // 審核：主視窗跳出權限對話框時，也可以在這裡按允許／拒絕；引擎不讓外掛代答的（只能本人回答），提示到主視窗
    if (isPermPrompt && !reviewReq) {
      row(`${paint(C.yellow, bold('! 審核'))} ${paint(C.text, clip(pendingCheck?.tool ?? '權限', inner - 22))} ${faint('這個只能在主視窗回答')}`)
      row(faint(THEME.div.repeat(inner)))
    }
    if (reviewReq) {
      const what = reviewReq.text ? `${reviewReq.tool} · ${reviewReq.text}` : reviewReq.tool
      row(`${paint(C.yellow, bold('! 審核'))} ${paint(C.text, clip(what, inner - 8))}`)
      const ok = chip('✓ 允許', C.green)
      const no = chip(`${I.quit} 拒絕`, C.red)
      const send = answer => sendAction('__review', { id: reviewReq.id, answer }, answer === 'allow' ? '已送出允許' : '已送出拒絕')
      row(ok + ' '.repeat(GAP) + no, null, [
        { from: 3, to: 2 + width(ok), act: () => send('allow') },
        { from: 3 + width(ok) + GAP, to: 2 + width(ok) + GAP + width(no), act: () => send('deny') },
      ])
      row(faint(THEME.div.repeat(inner)))
    }
    // 分頁列：目前分頁淡底色＋粗體；點擊或按 Tab 切換
    {
      let x = 3
      const tabHits = []
      const txt = FUNC_TABS.map(([k, name]) => {
        const t = ` ${name} `
        const out = k === funcTab ? `${BG(...C.track)}${paint(C.text, bold(t))}${ESC}49m` : label(t)
        tabHits.push({ from: x, to: x + width(t) - 1, act: () => setFuncTab(k) })
        x += width(t) + 1
        return out
      })
      row(txt.join(' '), null, tabHits)
      row(faint(THEME.div.repeat(inner)))
    }
    const parts = btns.map(([, t, c]) => chip(t, c))
    // 太窄就換兩行
    const lines = [[]]
    let w = 0
    parts.forEach((p, i) => {
      if (w && w + GAP + width(p) > inner) {
        lines.push([])
        w = 0
      }
      lines[lines.length - 1].push(i)
      w += (w ? GAP : 0) + width(p)
    })
    for (const idxs of lines) {
      let x = 3
      const lineHits = idxs.map(i => {
        const h = { from: x, to: x + width(parts[i]) - 1, act: () => runAction(btns[i][0]) }
        x += width(parts[i]) + GAP
        return h
      })
      row(idxs.map(i => parts[i]).join(' '.repeat(GAP)), null, lineHits)
    }
    if (actionNote && now < actionNote.until) {
      row(paint(actionNote.color, actionNote.text))
      isAnimating = true
    } else if (armed && now < armed.until) row(paint(C.red, armed.key === 'clear' ? '清除後無法復原，3 秒內再按一次' : armed.key === 'quit' ? '3 秒內再按一次離開面板' : '3 秒內再按一次確認壓縮'))
    closeBox()
    markRows(funcFrom, '')
  }

  const usageRows = rows.splice(usageMark)
  const usageHits = hits.splice(hitMark)
  isAfterBox = wasAfterBox
  const lcdH = lcdRange ? lcdRange[1] - lcdRange[0] + 1 : 0
  let budget = H - rows.length - usageRows.length - 1
  if (budget < 6 && lcdH) budget += lcdH // 放不下時會收起液晶螢幕
  if (budget < 6) budget += 3 // 也會拿掉框外標題

  // ── 工作框：第 1 層「這個對話」（mod 的真實狀態）、第 2 層「其他對話」（依 repo 分組）
  //    空間不夠時從最不重要的收：閒置的其他對話 → 已完成任務、耗時色條 → 待辦 → 只留進行中
  const running = visible
    .filter(s => s.id !== selfId && (s.isRunning || s.needsYou))
    .sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || b.lastAt - a.lastAt)
  const others = visible.filter(s => s.id !== selfId && !s.isRunning && !s.needsYou).sort((a, b) => b.lastAt - a.lastAt)
  const isNarrow = inner < 36
  // ── Git 區塊：這一輪有改檔案才出現，留到 commit 或下一輪沒改檔；衝突、rebase 一律出現
  const gitView = (() => {
    if (!git || git.none) return null
    const isWarn = !!(git.conflicts || git.op)
    const t = turnNow ?? lastTurn
    const key = `${selfId}|${t?.startedAt ?? 0}`
    const paths = git.files.map(f => f.path)
    if (gitBase.key !== key) gitBase = { key, paths: new Set(paths), head: git.last?.at ?? 0 }
    const isNewFile = paths.some(p => !gitBase.paths.has(p))
    // 只看 repo 裡的檔案：這一輪開始後有修改過的變動檔案（repo 外的編輯不算）
    const isTouched = !!t?.startedAt && git.files.some(f => (f.mtime ?? 0) >= t.startedAt)
    if (!isWarn && !isNewFile && !isTouched) return null
    const n = git.staged + git.modified + git.untracked + git.conflicts
    return { isWarn, n, h: 2 + (git.op ? 1 : 0) }
  })()
  // 工作框至少要留：數量、這個對話兩行、其他對話（標題＋需要你）
  const workMin = 4 + 3 + (visible.some(s => s.id !== selfId) ? 3 : 0)
  let gitH = gitView ? gitView.h + 3 : 0 // 框外標題＋上下框線
  const isGitInline = !!gitView && budget - gitH < workMin + 2 // 空間不夠：收成工作框最後一行
  if (isGitInline) gitH = budget - 1 >= workMin ? 1 : 0
  const gitLine = () => {
    const right = git.op ? paint(C.red, bold(git.op)) : git.conflicts ? paint(C.red, bold(`衝突 ${git.conflicts}`)) : faint(`${gitView.n} 變動`)
    const brW = inner - width(right) - 3
    return spread(`${paint(C.purple, I.branch)} ${paint(C.text, clip(git.branch || '(detached)', brW))}`, right)
  }
  budget -= gitH
  {
    const divider = () => {
      row(faint(THEME.div.repeat(inner)))
      budget--
    }
    var workFrom = rows.length
    const selfS = [...sessions.values()].find(s => s.id === selfId)
    const selfList = selfS?.list?.length ? selfS.list : items
    openBox('工作')
    // 任務數量：執行（對話）、進行、待辦（任務）；文字一律保留
    {
      let doingN = 0
      let todoN = 0
      for (const list of [selfList, ...[...running, ...others].map(s => s.list)])
        for (const t of list) t.status === 'in_progress' ? doingN++ : t.status === 'pending' && todoN++
      const execN = running.filter(s => s.isRunning).length + (isBusy ? 1 : 0)
      const chip = (color, icon, name, n) => `${paint(color, icon)} ${paint(color, name)} ${paint(C.text, bold(String(n)))}`
      const counts = chip(C.green, '▶', '執行', execN) + ' ' + chip(C.yellow, I.doing, '進行', doingN) + ' ' + chip(C.teal, I.todo, '待辦', todoN)
      const isCopy = copyNote && now < copyNote.until
      if (isCopy) isAnimating = true
      row(isCopy ? paint(C.green, clip(copyNote.text, inner)) : counts)
    }
    budget -= 4 // 框外標題、上框線、數量列、下框線

    // ── 第 1 層：這個對話
    const needN = running.filter(s => s.needsYou).length
    const otherN = running.length + others.length
    // 留給「其他對話」的列數：標題＋需要你的對話（最多 2 個）
    const reserveOthers = otherN ? 2 + Math.min(needN, 2) : 0
    if (selfId) {
      divider()
      const status =
        waitingFor === 'permission prompt' ? tag(C.yellow, '等你確認')
        : phase === 'ask' ? tag(C.yellow, '等你回覆')
        : isBusy ? tag(C.green, `▶ ${clip(phaseTool || (phase === 'writing' ? '回覆中' : '思考中'), 12)}`)
        : ''
      const head = faint('這個對話')
      const title = selfS?.title || ''
      const titleW = inner - width(strip(head)) - 3 - width(status) - 1
      row(spread(head + (title && titleW > 4 ? ` ${faint('·')} ${paint(C.text, bold(clip(title, titleW)))}` : ''), status))
      budget--
      // 本輪／上一輪；自動審核中的工具放右側
      let reviewTag = ''
      if (pendingCheck && !isPermPrompt) {
        const waitSec = Math.max(0, Math.floor((now - (pendingCheck.at ?? now)) / 1000))
        reviewTag = paint(C.blue, `${I.reset} 審核 ${clip(pendingCheck.tool, 12)}${waitSec >= 10 ? ` ${waitSec}s` : ''}`)
        var reviewShort = paint(C.blue, `${I.reset} ${clip(pendingCheck.tool, 8)}`)
        isAnimating = true
      }
      const t = turnNow ?? lastTurn
      if (t) {
        const ms = (turnNow ? now : t.endedAt ?? now) - t.startedAt
        const dur = ms >= 60000 ? `${Math.floor(ms / 60000)}m${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}s` : `${Math.floor(ms / 1000)}s`
        const lead = turnNow ? paint(C.claude, `${I.doing} 本輪`) : paint(C.green, `${I.done} 上一輪`)
        const bits = [`${lead} ${paint(C.text, dur)}`]
        const errBit = t.errors ? [paint(C.red, `${t.errors} 錯誤`)] : []
        const fits = (bs, tg) => width(bs.join(` · `)) + (tg ? width(tg) + 1 : 0) <= inner
        let use = t.edits ? [...bits, label(`${t.edits} 修改`), ...errBit] : [...bits, ...errBit]
        let tg = reviewTag
        if (!fits(use, tg)) use = [...bits, ...errBit]
        if (!fits(use, tg) && tg) tg = reviewShort
        if (!fits(use, tg)) use = bits
        row(spread(use.join(` ${faint('·')} `), tg))
        budget--
      } else if (reviewTag) {
        row(reviewTag)
        budget--
      }
      // 權限：只在有拒絕或真的在等你時出現
      const nDeny = checks.filter(c => c.d === 'deny').length
      const nWait = isPermPrompt ? checks.filter(c => c.d === 'wait').length : 0
      if (nDeny || nWait) {
        const parts = []
        if (nDeny) parts.push(paint(C.red, `${nDeny} 拒絕`))
        if (nWait) parts.push(paint(C.yellow, `${nWait} 等你確認`))
        row(`${paint(nDeny ? C.red : C.yellow, bold('! 權限'))} ${parts.join(faint(' · '))}`)
        budget--
      }
      // 這個對話的任務：進行中 → 待辦 → 已完成；寬度或高度不夠時不畫進度條與耗時色條
      if (selfList.length) {
        const durOf = t => (t.startedAt ? (t.endedAt ?? now) - t.startedAt : 0)
        const done = selfList.filter(t => t.status === 'completed').length
        const doing = selfList.filter(t => t.status === 'in_progress').length
        const room = () => budget - reserveOthers
        if (!isNarrow && room() >= 4) {
          const tail = ` ${done}/${selfList.length}`
          row(P + '  ' + segBlocks(done, doing, selfList.length, Math.min(BAR_MAX, inner - 2 - width(tail))) + label(tail))
          budget--
        }
        const totalDur = selfList.reduce((n, t) => n + durOf(t), 0)
        const list = [
          ...selfList.filter(t => t.status === 'in_progress'),
          ...selfList.filter(t => t.status === 'pending'),
          ...selfList.filter(t => t.status === 'completed').sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0)),
        ]
        let left = list.length
        for (const t of list) {
          const isDoing = t.status === 'in_progress'
          const isDone = t.status === 'completed'
          // 進行中至少留一個；其他要留一列給「+N 項」
          if (!(isDoing && left === list.length) && room() < 2) break
          if (isDone && room() < 4) break
          const icon = isDoing ? paint(C.yellow, I.doing) : isDone ? paint(C.green, I.done) : paint(C.label, I.todo)
          const text = clip(t.text, inner - 4)
          row(P + `  ${icon} ${isDoing ? paint(C.text, bold(text)) : isDone ? faint(text) : paint(C.text, text)}`)
          budget--
          left--
          if (t.startedAt && !isNarrow && room() >= 6) {
            const d = durOf(t)
            const share = totalDur ? d / totalDur : 0
            const info = ` ${fmtDur(d)} · ${Math.round(share * 100)}%`
            const barW = Math.max(4, Math.min(BAR_MAX, inner - 4 - width(info)))
            const fill = Math.max(1, Math.round(share * barW))
            const col = isDoing ? C.yellow : isDone ? C.green : C.label
            row(P + `    ${paint(col, '▬'.repeat(fill))}${paint(C.track, '▬'.repeat(barW - fill))}${faint(info)}`)
            budget--
            if (isDoing && isMotion) isAnimating = true
          }
        }
        if (left > 0) {
          row(faint(`    +${left} 項`))
          budget--
        }
      }
    }

    // ── 第 2 層：其他對話（依 repo 分組；需要你的優先）
    if (!isScanned) {
      divider()
      row(label(`掃描對話紀錄… ${Math.round(scanProgress * 100)}%`))
      budget--
    } else if (otherN && budget >= 2) {
      divider()
      const sum = [`${otherN}`]
      if (needN) sum.push(paint(C.yellow, `${needN} 需要你`))
      row(spread(faint('其他對話'), sum.join(faint(' · '))))
      budget--
      const isLive = s => s.isRunning || s.needsYou
      const oneLine = (s, indent) => {
        const right = s.needsYou
          ? tag(C.yellow, '需要你')
          : s.isRunning
            ? tag(C.green, `▶ ${clip(s.tool || '執行中', 8)}`)
            : isNarrow
              ? label(`${s.list.filter(t => t.status === 'completed').length}/${s.list.length}`)
              : `${label(`${s.list.filter(t => t.status === 'completed').length}/${s.list.length}`)}  ${faint(ago(now - s.lastAt).padStart(4))}`
        const w = inner - indent - 2 - width(right) - 1
        row(P + ' '.repeat(indent) + faint('•') + ' ' + spread(paint(C.text, clip(s.title || s.id.slice(0, 8), w)), right, inner - indent - 2), null, s.needsYou ? { from: 1, to: WW, act: () => copyResume(s.id, `${s.project} · ${s.title || s.id.slice(0, 8)}`) } : undefined)
        budget--
      }
      const groups = new Map()
      for (const s of [...running, ...others]) {
        const k = repoOf(s.cwd) || s.project || '其他'
        if (!groups.has(k)) groups.set(k, [])
        groups.get(k).push(s)
      }
      const lastOf = ss => Math.max(...ss.map(s => s.lastAt || 0))
      const list = [...groups.entries()].sort(([, x], [, y]) => Number(y.some(isLive)) - Number(x.some(isLive)) || lastOf(y) - lastOf(x))
      // 空間夠才分 repo 標題；不夠時只列需要你／執行中的對話
      const isGrouped = budget >= list.length * 2 + Math.min(otherN, 6)
      let shown = 0
      if (isGrouped) {
        let shownGroups = 0
        for (const [name, ss] of list) {
          if (budget < 2) break
          row(P + spread(paint(C.label, bold(clip(name, inner - 6))), faint(String(ss.length)), inner))
          budget--
          shownGroups++
          let k = 0
          for (const s of ss) {
            if (budget < 1 || (!isLive(s) && budget < 2)) break
            oneLine(s, 2)
            k++
          }
          shown += k
          if (k < ss.length && budget > 0) {
            row(faint(`    +${ss.length - k} 個對話`))
            budget--
          }
        }
        if (shownGroups < list.length && budget > 0) row(faint(`+${list.length - shownGroups} 個 repo`))
      } else {
        for (const s of running) {
          if (budget < 2) break
          oneLine(s, 0)
          shown++
        }
        if (otherN - shown > 0 && budget > 0) {
          row(faint(`  +${otherN - shown} 個對話`))
          budget--
        }
      }
    } else if (!selfId && !otherN) {
      divider()
      row(faint('沒有執行中或未完成的任務'))
      budget--
    }
    if (isGitInline && gitH) {
      if (budget >= 2) divider()
      row(gitLine())
      budget--
    }
    closeBox()
    markRows(workFrom, '')
  }

  // ── Git 區塊（工作框下方）
  if (gitView && !isGitInline) {
    const gitFrom = rows.length
    openBox('Git', gitView.isWarn ? C.red : C.line2)
    const remote = git.upstream
      ? git.ahead || git.behind
        ? `${git.ahead ? paint(C.blue, `↑${git.ahead}`) : ''}${git.ahead && git.behind ? ' ' : ''}${git.behind ? paint(C.orange, `↓${git.behind}`) : ''}`
        : faint('已同步')
      : paint(C.orange, '未推送')
    const br = `${paint(C.purple, I.branch)} ${paint(C.text, bold(clip(git.branch || '(detached)', inner - 14)))}`
    {
      row(spread(br, remote))
      if (git.op) row(paint(C.red, bold(`● ${git.op} 進行到一半`)))
      const parts = []
      if (git.conflicts) parts.push(paint(C.red, `! ${git.conflicts} 衝突`))
      if (git.staged) parts.push(paint(C.green, `● ${git.staged} 暫存`))
      if (git.modified) parts.push(paint(C.yellow, `~ ${git.modified} 修改`))
      if (git.untracked) parts.push(paint(C.teal, `+ ${git.untracked} 新增`))
      row(parts.length ? parts.join(isNarrow ? ' ' : faint(' · ')) : paint(C.green, '✓ 已全部提交'))
    }
    closeBox()
    markRows(gitFrom, '')
  }

  // ── 用量：接在任務框後面，點擊區域的列號跟著位移
  {
    const shift = rows.length - usageMark
    for (const h of usageHits) hits.push({ ...h, row: h.row + shift })
    rows.push(...usageRows)
  }

  // ── 輸出
  const dropRows = (a, n) => {
    rows.splice(a, n)
    hits = hits.filter(h => h.row <= a || h.row > a + n).map(h => (h.row > a + n ? { ...h, row: h.row - n } : h))
  }
  if (rows.length > H && lcdRange) {
    const [a, b] = lcdRange
    dropRows(a, b - a + (rows[b] === '' ? 1 : 0))
    const plain = i => strip(rows[i] ?? '').replace(/^[-]+/, '')
    if (plain(a - 1).startsWith('╭') && plain(a).startsWith('╰')) {
      const isTitleRow = a >= 2 && !/^[╭╰│]/.test(plain(a - 2)) && plain(a - 2).trim()
      dropRows(isTitleRow ? a - 2 : a - 1, isTitleRow ? 3 : 2)
    }
  }
  const isTitle = t => /^[-]*/.test(t)
  for (let i = rows.length - 1; i >= 0 && rows.length > H; i--) if (isTitle(rows[i])) dropRows(i, 1)
  for (const mark of ['', '', '', '']) {
    if (rows.length <= H) break
    const a = rows.findIndex(t => t.startsWith(mark))
    if (a < 0) continue
    let n = 0
    while (a + n < rows.length && rows[a + n].startsWith(mark)) n++
    dropRows(a, n)
  }
  for (let i = 0; i < rows.length; i++) rows[i] = rows[i].replace(/^[-]+/, '')
  const out = rows.slice(0, H).map(t => {
    if (width(t) > WW) t = clip(strip(t), WW)
    if (isOffline) t = faint(strip(t))
    return t + `${ESC}0m`
  })
  process.stdout.write(`${ESC}H` + out.join(`${ESC}K\n`) + `${ESC}K${ESC}J`)
  lastAnimating = isAnimating
}

// ---------- 啟動 ----------
process.stdout.write(`${ESC}?1049h${ESC}?25l${ESC}?7l${ESC}?1000h${ESC}?1002h${ESC}?1006h${ESC}2J`)
function restart() {
  saveCache(true)
  savePet(true)
  process.stdout.write(`${ESC}0m${ESC}?1006l${ESC}?1002l${ESC}?1000l${ESC}?7h${ESC}?25h${ESC}?1049l`)
  process.exit(RESTART)
}
function quit() {
  saveCache(true)
  savePet(true)
  process.stdout.write(`${ESC}0m${ESC}?1006l${ESC}?1002l${ESC}?1000l${ESC}?7h${ESC}?25h${ESC}?1049l`)
  process.exit(0)
}
if (process.stdin.isTTY || process.env.WORK_PANEL_TEST_INPUT) {
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.on('data', d => {
    const k = d.toString()
    const evs = [...k.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)]
    if (evs.length) {
      for (const [, b, x, y, t] of evs) {
        if (petMouse(Number(b), Number(x), Number(y), t === 'M')) continue
        if (b === '0' && t === 'M') hits.find(h => h.row === Number(y) && Number(x) >= h.from && Number(x) <= h.to)?.act?.()
      }
      draw()
      return
    }
    if (menuKey(k)) {
      draw()
      return
    }
    if (k === '\x1b' && menu) {
      menu = null
      draw()
      return
    }
    if (k.startsWith('\x1b')) return
    if (k === 'q' || k === '\x03') quit()
    if (k === 'r') restart()
    if (k === 's') isDetail = !isDetail
    if (k === 'm') isMotion = !isMotion
    if (k === '\t') setFuncTab(FUNC_TABS[(FUNC_TABS.findIndex(([key]) => key === funcTab) + 1) % FUNC_TABS.length][0])
    draw()
  })
}
process.stdout.on('resize', () => {
  process.stdout.write(`${ESC}2J`)
  draw()
})
process.on('SIGINT', quit)

loadPet()
loadCache()
draw()
ping()
loadTasks()
fetchUsage()
scanTokens()
readGit()
setInterval(() => (isBusy || Date.now() - gitAt >= 10_000) && readGit(), 3_000) // 回應中每 3 秒，平常每 10 秒
setInterval(ping, 15_000)
setInterval(loadTasks, 1_000)
setInterval(scanTokens, 5_000)
setInterval(() => {
  if (lastAnimating) draw()
}, 125)
setInterval(draw, 30_000)
