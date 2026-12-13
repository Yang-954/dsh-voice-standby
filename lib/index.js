/**
 * dsh-voice-standby —— 语音助手（自研版）（自带脚本与模型的完整插件）
 *
 * 装进 DSH 启动后自动做两件事：
 *   听：voice/voice_listen.py —— 唤醒词 → 录音 → 本地 SenseVoice 转文字
 *       → 写 outbox.json → 界面插件 insertText + submit（自动发送）
 *   说：voice/voice_speak.py  —— 盯会话文件，把新回答用在线语音（晓晓/云希）念出来，
 *       在线失败自动退回系统语音；支持被打断与「续」续播
 *
 * 起子进程之前先探一次 Python 依赖；跑起来崩了会自动重启（1s/5s/15s），
 * 崩因写进 /status 和 /latest，界面会在输入框那儿显示一行提示，不再静默失效。
 *
 * 目录约定（分成两半）：
 *   <插件目录>/lib/      ← 本文件与界面脚本（只读）
 *   <插件目录>/voice/   ← Python 脚本（只读）
 *   <插件目录>/models/   ← 唤醒词模型（只读）
 *   ~/.dsh/dsh-voice-standby/  ← 用户数据（可写）
 *       配置、日志、缓存、状态信号、临时文件都在这儿。
 *   为什么分开：pnpm 安装时包里的文件是硬链接到全局 store 的，
 *   原地写会污染 store，插件升级还会把用户改过的配置还原。
 *
 * 可用接口：
 *   GET  /api/voice-standby/latest   取新文字（附带 listen/speak/error 健康状态）
 *   POST /api/voice-standby/ack      插入回执
 *   POST /api/voice-standby/voice-turn  标记“这轮是语音提问”
 *   GET  /api/voice-standby/status   看状态
 *   POST /api/voice-standby/start | stop
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { dataDir, seedDataDir, cleanupOnUninstall } from './data-dir.js'
import { checkModel, repairModel } from './model-manager.js'
import { Notifier, listenInBackground } from './notify.js'

export const name = 'dsh-voice-standby'

export const inject = ['webServer', 'sessionController', 'sessions']

const HERE = path.dirname(fileURLToPath(import.meta.url)) // ../dsh-voice-standby/lib
const PKG_DIR = path.resolve(HERE, '..') // ../dsh-voice-standby
/** 包内的 Python 脚本目录（只读）。 */
const PKG_VOICE = path.join(PKG_DIR, 'voice')
/** 用户数据目录（可写）：配置、日志、缓存、状态。 */
const VOICE = process.env.VOICE_DIR || dataDir()

const MAX_RESTARTS = 3
const RETRY_DELAYS = [1000, 5000, 15000]
const STABLE_MS = 60_000 // 活过这么久算“稳了”，重启计数清零
const DEP_RETRY_MS = 60_000
const DEP_MAX_RETRY = 10
const LOG_MAX_BYTES = 5 * 1024 * 1024
const REQUIRED_MODULES = 'import sherpa_onnx, sounddevice, zstandard, numpy'

/**
 * 找 DSH 自带的 Python：显式环境变量 > 任意 runtime 目录 > 老的固定名字。
 * 不再写死 dsh-primary-runtime，DSH 换 runtime 名也不用改代码。
 */
function findPython() {
  if (process.env.VOICE_PYTHON) return process.env.VOICE_PYTHON
  const root = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
  const exeIn = (dir) => path.join(root, dir, 'dependencies', 'python', 'python.exe')
  const preferred = exeIn('dsh-primary-runtime')
  if (fs.existsSync(preferred)) return preferred
  try {
    for (const dir of fs.readdirSync(root)) {
      const exe = exeIn(dir)
      if (fs.existsSync(exe)) return exe
    }
  } catch {
    /* 没有 runtime 目录就走下面的兜底路径 */
  }
  return preferred
}

function readDevice(defaultDevice) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(VOICE, 'device.json'), 'utf8'))
    if (Number.isFinite(Number(cfg.device))) return Number(cfg.device)
  } catch {
    /* 没有就交给脚本用默认设备 */
  }
  return defaultDevice
}

const DEFAULTS = {
  outboxPath: path.join(VOICE, 'outbox.json'),
  ackPath: path.join(VOICE, 'outbox.ack.json'),
  pythonExe: findPython(),
  // 脚本在包里（只读），数据在数据目录（可写）—— 两边分开。
  scriptPath: path.join(PKG_VOICE, 'voice_listen.py'),
  speakScriptPath: path.join(PKG_VOICE, 'voice_speak.py'),
  device: readDevice(-1),
  autoStart: true,
  speakEnabled: true
}

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-voice-standby',
    validate(value) {
      const input = value && typeof value === 'object' ? value : {}
      const out = { ...DEFAULTS }
      for (const key of ['outboxPath', 'ackPath', 'pythonExe', 'scriptPath', 'speakScriptPath']) {
        if (typeof input[key] === 'string' && input[key].trim() !== '') out[key] = input[key]
      }
      if (Number.isFinite(Number(input.device))) out.device = Number(input.device)
      if (typeof input.autoStart === 'boolean') out.autoStart = input.autoStart
      if (typeof input.speakEnabled === 'boolean') out.speakEnabled = input.speakEnabled
      return { value: out }
    }
  }
}

const kids = { listen: null, speak: null }

// 每个子进程的看护状态：崩因、重启次数、重启定时器
const sup = {
  listen: { error: null, failures: 0, timer: null, tail: '', stopping: false, startedAt: 0 },
  speak: { error: null, failures: 0, timer: null, tail: '', stopping: false, startedAt: 0 }
}

let activeCfg = null
let depTimer = null
let depAttempts = 0
let deps = null // { ok, message, at, exe }
let childDevice = null
let logStream = null

function firstLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const line = lines.length ? lines[lines.length - 1] : ''
  return line.length > 300 ? line.slice(0, 300) : line
}

function recordError(scope, message) {
  const s = sup[scope]
  if (s) s.error = { message, at: Date.now() }
}

function lastProblem() {
  const errs = [sup.listen.error, sup.speak.error].filter(Boolean).sort((a, b) => b.at - a.at)
  if (errs.length) return errs[0].message
  if (deps && !deps.ok) return deps.message
  return null
}

function fileAgeMs(file) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs
  } catch {
    return Infinity
  }
}

/**
 * 界面上的那个状态点：等唤醒 / 录音中 / 思考中 / 正在念 / 未就绪。
 * 只看几个标记文件的时间戳，不用额外进程通信：
 *   recording.flag —— 监听脚本在录音时写，录完就删
 *   speaking.flag  —— 朗读脚本边放边刷新
 *   voice_turn.json—— 这轮是用嘴问的、还没念到答案
 */
/**
 * 「发送前等待」的秒数 —— 从数据目录的 voice.json 读。
 *
 * 客户端拿它算确认条的倒计时。0 = 立即发送。
 */
function readConfirmSeconds() {
  try {
    const cfg = readJson(path.join(VOICE, 'voice.json'))
    const value = Number(cfg && cfg.confirm_seconds)
    if (Number.isFinite(value)) return Math.max(0, Math.round(value))
  } catch {
    /* 读不到就用默认 */
  }
  return 2
}

/**
 * 语音发送方式 —— 从数据目录的 voice.json 读。
 *
 * 'queue'（默认）：排队，等当前这轮跑完再处理。
 * 'steer'：插话，塞进正在跑的那轮里（相当于 Cmd/Ctrl+Enter）。
 *
 * 客户端按这个决定走哪条发送路径。
 */
function readSendMode() {
  try {
    const cfg = readJson(path.join(VOICE, 'voice.json'))
    return cfg && cfg.send_mode === 'steer' ? 'steer' : 'queue'
  } catch {
    return 'queue'
  }
}

/**
 * 绑定的会话 ID —— 从数据目录的 voice.json 读。
 *
 * 空串 = 不绑定，语音跟着「当前打开的窗口」走。
 * 有值 = 固定发给这个会话（哪怕你在别的窗口说话）。
 *
 * 为什么需要绑定：语音助手是全局的（麦克风一直在听），
 * 而 DSH 可以同时开着好几个会话。不绑定的话就得猜，
 * 猜错就会把话发到别的会话里去 —— 这是真出过的问题。
 */
function readBoundSessionId() {
  try {
    const cfg = readJson(path.join(VOICE, 'voice.json'))
    const id = cfg && typeof cfg.session_id === 'string' ? cfg.session_id.trim() : ''
    return id
  } catch {
    return ''
  }
}

/**
 * 智能体状态缓存。
 *
 * speak 进程状态一变就 fire 一个事件（voice_state），
 * Host 收到才去读 agent_state.json —— 不用一直轮询文件。
 *
 * 文件仍然是状态的最终来源（留痕、查日志、崩了查最后状态），
 * 事件只负责「马上告诉我变了」。
 *
 * agent_state.json 里是会话文件里真实的轮次进度
 * （最新 turn/start 的轮号 > 最新 turn/end 的轮号 = 这一轮还在进行）。
 * 超过 30 秒没更新就不信它（朗读进程可能挂了）。
 */
let agentStateCache = { value: null, at: 0 }

/** 读 agent_state.json（状态真身永远在文件里）。 */
function readAgentStateFile() {
  try {
    const raw = fs.readFileSync(path.join(VOICE, 'agent_state.json'), 'utf8')
    const data = JSON.parse(raw)
    const at = Number(data.at) || 0
    if (!at || Date.now() - at > 30_000) return null
    return data
  } catch {
    return null
  }
}

/**
 * 智能体状态：优先用缓存（事件推过来的），太旧了才读文件。
 *
 * 缓存 3 秒内有效 —— 事件万一丢了，文件兜底。
 */
function readAgentState() {
  const cached = agentStateCache
  if (cached.value && Date.now() - cached.at < 3000) return cached.value
  const value = readAgentStateFile()
  if (value) {
    agentStateCache = { value, at: Date.now() }
  }
  return value
}

function voiceState() {
  if (!kids.listen) return 'down'
  if (fileAgeMs(path.join(VOICE, 'recording.flag')) < 90_000) return 'recording'
  if (fileAgeMs(path.join(VOICE, 'speaking.flag')) < 2_000) return 'speaking'
  // 智能体还在这一轮里干活（工具调用、生成中）→ 思考中
  const agent = readAgentState()
  if (agent && agent.state === 'thinking') return 'thinking'
  if (fileAgeMs(path.join(VOICE, 'followup.flag')) < 60_000) return 'followup'
  // voice_turn.json 是「这一轮是语音提问」的标记（一次性，用完就删），
  // **不是**「正在思考」的标记。拿它当兜底会让状态在回答结束后
  // 还显示 5 分钟「思考中」，而且它不会自己切回「已就绪」。
  // 只在拿不到 agent 状态时用它兜底，窗口也缩到 15 秒。
  if (!agent && fileAgeMs(path.join(VOICE, 'voice_turn.json')) < 15_000) return 'thinking'
  return 'idle'
}

function health() {
  return {
    listen: kids.listen !== null,
    speak: kids.speak !== null,
    error: lastProblem(),
    deps: deps ? { ok: deps.ok, message: deps.message } : null,
    restarts: { listen: sup.listen.failures, speak: sup.speak.failures }
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value), 'utf8')
    return true
  } catch {
    return false
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      data += chunk
      // 超限就断开并立刻收尾，否则这个请求会一直挂着不返回
      if (data.length > 1e6) {
        finish('')
        req.destroy()
      }
    })
    req.on('end', () => finish(data))
    req.on('error', () => finish(''))
  })
}

function ensureLog() {
  if (logStream) return logStream
  const file = path.join(VOICE, 'voice.log')
  try {
    if (fs.statSync(file).size > LOG_MAX_BYTES) {
      fs.rmSync(file + '.1', { force: true })
      fs.renameSync(file, file + '.1')
    }
  } catch {
    /* 文件不存在就不用转 */
  }
  logStream = fs.createWriteStream(file, { flags: 'a' })
  return logStream
}

function closeLog() {
  if (!logStream) return
  try {
    logStream.end()
  } catch {
    /* 忽略 */
  }
  logStream = null
}

function spawnChild(key, exe, scriptArgs) {
  const log = ensureLog()
  const s = sup[key]
  s.stopping = false
  s.tail = ''
  const kid = spawn(exe, scriptArgs, {
    cwd: VOICE,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      // 告诉 Python 数据目录在哪儿（配置、日志、缓存、状态都写那儿）
      VOICE_DATA_DIR: VOICE,
      // 包内目录（脚本、模型）—— 只读，Python 要从这里找模型
      VOICE_PKG_DIR: PKG_VOICE
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const collect = (chunk) => {
    s.tail = (s.tail + chunk.toString('utf8')).slice(-2000)
  }
  if (kid.stdout) {
    kid.stdout.on('data', collect)
    kid.stdout.pipe(log, { end: false })
  }
  if (kid.stderr) {
    kid.stderr.on('data', collect)
    kid.stderr.pipe(log, { end: false })
  }
  s.startedAt = Date.now()
  kid.on('close', (code, signal) => {
    if (kids[key] === kid) kids[key] = null
    if (s.stopping) return
    // 活够久说明这次是真的跑起来了，之前几次崩不算连坐
    if (Date.now() - s.startedAt > STABLE_MS) s.failures = 0
    const label = key === 'listen' ? '监听进程' : '朗读进程'
    const reason = firstLine(s.tail) || '退出码 ' + code + (signal ? ' / ' + signal : '')
    recordError(key, label + '退出了：' + reason)
    scheduleRestart(key)
  })
  kids[key] = kid
  return kid
}

function scheduleRestart(key) {
  const s = sup[key]
  if (!activeCfg || s.stopping || s.timer) return
  if (s.failures >= MAX_RESTARTS) {
    if (s.error) s.error.message += '（已自动重启 ' + MAX_RESTARTS + ' 次仍失败，不再重试）'
    return
  }
  const delay = RETRY_DELAYS[Math.min(s.failures, RETRY_DELAYS.length - 1)]
  s.failures += 1
  s.timer = setTimeout(() => {
    s.timer = null
    startOne(key, activeCfg)
  }, delay)
  if (typeof s.timer.unref === 'function') s.timer.unref()
}

function fail(key, message) {
  if (key) recordError(key, message)
  return { ok: false, message }
}

function startOne(key, cfg) {
  const s = sup[key]
  if (!cfg) return fail(key, '插件未启动')
  if (kids[key]) return { ok: true, alreadyRunning: true, pid: kids[key].pid }
  if (s.timer) {
    clearTimeout(s.timer)
    s.timer = null
  }
  s.stopping = false
  if (key === 'speak' && !cfg.speakEnabled) return { ok: true, skipped: 'speakEnabled=false' }
  if (!fs.existsSync(cfg.pythonExe)) return fail(key, '找不到 Python：' + cfg.pythonExe)
  const script = key === 'listen' ? cfg.scriptPath : cfg.speakScriptPath
  if (!fs.existsSync(script)) return fail(key, '找不到脚本：' + script)
  const args = key === 'listen' ? [cfg.scriptPath, '--live'] : [cfg.speakScriptPath]
  if (key === 'listen' && cfg.device >= 0) args.push('--device', String(cfg.device))
  try {
    const kid = spawnChild(key, cfg.pythonExe, args)
    if (key === 'listen') childDevice = cfg.device
    s.error = null
    return { ok: true, pid: kid.pid, device: key === 'listen' ? cfg.device : undefined }
  } catch (err) {
    return fail(key, err instanceof Error ? err.message : String(err))
  }
}

/**
 * 起子进程之前先确认 Python 依赖装好了。
 * 缺包时直接给出“跑 install.ps1”的结论，并且每分钟自己再试一次，
 * 装完依赖不用重启 DSH 也能自己活过来。
 */
function checkDeps(cfg, cb) {
  if (deps && deps.exe === cfg.pythonExe && Date.now() - deps.at < DEP_RETRY_MS) {
    return cb(deps)
  }
  if (!fs.existsSync(cfg.pythonExe)) {
    deps = { ok: false, exe: cfg.pythonExe, at: Date.now(), message: '找不到 Python：' + cfg.pythonExe }
    return cb(deps)
  }
  execFile(
    cfg.pythonExe,
    ['-c', REQUIRED_MODULES],
    { timeout: 30_000, windowsHide: true },
    (err, _stdout, stderr) => {
      deps = err
        ? {
            ok: false,
            exe: cfg.pythonExe,
            at: Date.now(),
            message:
              '缺 Python 依赖（跑一次 install.ps1）：' +
              (firstLine(stderr) || err.message)
          }
        : { ok: true, exe: cfg.pythonExe, at: Date.now(), message: '' }
      cb(deps)
    }
  )
}

function startAll(cfg, forceCheck = false) {
  if (!cfg) return
  if (forceCheck) deps = null
  checkDeps(cfg, (res) => {
    if (!activeCfg) return
    if (!res.ok) {
      if (!depTimer && depAttempts < DEP_MAX_RETRY) {
        depAttempts += 1
        depTimer = setTimeout(() => {
          depTimer = null
          startAll(activeCfg)
        }, DEP_RETRY_MS)
        if (typeof depTimer.unref === 'function') depTimer.unref()
      }
      return
    }
    depAttempts = 0
    startOne('listen', cfg)
    startOne('speak', cfg)
  })
}

function startListener(cfg) {
  return startOne('listen', cfg)
}

function startSpeaker(cfg) {
  return startOne('speak', cfg)
}

function killKey(key) {
  const s = sup[key]
  if (s.timer) {
    clearTimeout(s.timer)
    s.timer = null
  }
  s.stopping = true
  const kid = kids[key]
  if (!kid) return false
  try {
    kid.kill()
  } catch {
    /* 已经退了 */
  }
  kids[key] = null
  return true
}

function stopAll() {
  const a = killKey('listen')
  const b = killKey('speak')
  if (depTimer) {
    clearTimeout(depTimer)
    depTimer = null
  }
  childDevice = null
  for (const key of Object.keys(sup)) {
    sup[key].failures = 0
    sup[key].error = null
  }
  closeLog()
  return a || b
}

/**
 * 当前的会话 ID。
 *
 * 「当前」= 最近被写过的那个会话文件 —— 跟朗读进程盯的是同一个判定
 * （voice_speak.py 的 newest_session_file()）。
 *
 * 注意 ID **带 `session-` 前缀**（DSH 的 SessionId 就是 `session-<uuid>`），
 * 截掉前缀 DSH 会报「session not found」。
 *
 * @returns {string} 会话 ID；找不到就空串
 */
function currentSessionId() {
  const root = path.join(os.homedir(), '.dsh', 'sessions')
  let newest = ''
  let newestTime = 0
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      // 会话目录叫 session-<id> —— 目录名本身就是 SessionId
      if (entry.name.startsWith('session-') && entry.name.length > 8) {
        const file = path.join(full, 'session.v4.jsonl.zstd')
        try {
          const stat = fs.statSync(file)
          if (stat.size > 0 && stat.mtimeMs > newestTime) {
            newestTime = stat.mtimeMs
            newest = entry.name
          }
        } catch {
          /* 没有这个文件就跳过 */
        }
      } else {
        walk(full, depth + 1)
      }
    }
  }
  walk(root, 0)
  return newest
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
  activeCfg = cfg

  // 首次启动：把包里的默认配置搬到数据目录。
  // 只搬还没有的 —— 用户改过的保留，不会被还原。
  ctx.effect(() => {
    try {
      const { moved, kept } = seedDataDir(PKG_VOICE, VOICE)
      if (moved.length) {
        console.log(`[dsh-voice-standby] 首次启动，已把默认配置搬到数据目录：${moved.join('、')}`)
      }
      if (kept.length) {
        console.log(`[dsh-voice-standby] 数据目录已有这些配置，保留不动：${kept.join('、')}`)
      }
    } catch (error) {
      console.warn('[dsh-voice-standby] 初始化数据目录失败：', error)
    }
    return () => {}
  })

  // 唤醒词模型：包里只有压缩包，模型文件是解压出来的。
  // 少了就自动补 —— 先用本地的压缩包，没有再从 git 仓库拉。
  ctx.effect(() => {
    const state = checkModel()
    if (state.present) {
      console.log('[dsh-voice-standby] 唤醒词模型已就位')
      return () => {}
    }
    console.warn(
      `[dsh-voice-standby] 唤醒词模型不完整（缺：${state.missing.join('、')}），正在补全…`
    )
    void repairModel('', VOICE)
      .then((result) => {
        if (result.ok) {
          console.log(`[dsh-voice-standby] ${result.message}`)
        } else {
          console.error(`[dsh-voice-standby] 唤醒词模型补全失败：${result.message}`)
          console.error('[dsh-voice-standby] 可以在面板里点「修复模型」重试')
        }
      })
      .catch((error) => {
        console.error('[dsh-voice-standby] 补全模型出错：', error)
      })
    return () => {}
  })

  // 状态变化通知：speak 进程 fire 事件，我们收到才去读文件。
  // 文件仍然是状态的最终来源（留痕 + 兜底），事件只管「马上告诉我」。
  ctx.effect(() => {
    let listener = null
    try {
      listener = listenInBackground('voice_state', () => {
        const value = readAgentStateFile()
        if (value) agentStateCache = { value, at: Date.now() }
      })
    } catch (error) {
      // 拿不到事件对象就退回轮询读文件（慢一点，但能用）。
      console.warn('[dsh-voice-standby] 状态事件监听不可用，改用轮询：', error)
    }
    return () => {
      if (listener) listener.stop()
    }
  })

  ctx.effect(() => {
    if (cfg.autoStart) startAll(cfg)
    return () => {
      activeCfg = null
      stopAll()
      // 插件被卸载时把数据目录一起清掉（禁用不会 —— 见 cleanupOnUninstall 的说明）
      void cleanupOnUninstall(PKG_DIR, VOICE)
    }
  })
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/api/voice-standby',
      handler: async (req, res) => {
        const url = String(req.url ?? '')
        try {
          // 只接受本机界面（同源）的请求：防止你浏览器里随便一个网页偷偷读写这些接口
          const origin = String(req.headers.origin || '')
          if (origin && !/^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|tauri:\/\/|app:\/\/)/i.test(origin)) {
            return sendJson(res, 403, { ok: false, message: 'cross-origin request blocked' })
          }
          if (req.method === 'GET' && url.startsWith('/api/voice-standby/latest')) {
            const item = readJson(cfg.outboxPath)
            const ack = readJson(cfg.ackPath)
            // 「发送前等待」的秒数 —— 客户端拿它算确认条的倒计时
            const confirmSeconds = readConfirmSeconds()
            if (!item || typeof item.seq !== 'number') {
              return sendJson(res, 200, {
                ok: true,
                seq: 0,
                text: '',
                acked: true,
                state: voiceState(),
                confirmSeconds,
                sendMode: readSendMode(),
                ...health()
              })
            }
            const acked = ack && typeof ack.seq === 'number' ? ack.seq : 0
            return sendJson(res, 200, {
              ok: true,
              seq: item.seq,
              text: typeof item.text === 'string' ? item.text : '',
              ts: item.ts ?? null,
              acked: item.seq <= acked,
              state: voiceState(),
              confirmSeconds,
              sendMode: readSendMode(),
              ...health()
            })
          }

          // 发一条消息到会话（插话/排队都由这里走）
          //
          // 为什么不走浏览器插槽的 inputActions.submit()：
          // 那里的 submit() 写死了 queue，拿不到模式参数。
          // sessionController.prompt() 才带 mode（'queue' | 'steer'）。
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/send')) {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              return sendJson(res, 400, { ok: false, message: 'bad json' })
            }
            const text = typeof body.text === 'string' ? body.text : ''
            if (!text.trim()) {
              return sendJson(res, 200, { ok: false, message: '没有要发的内容' })
            }
            // 会话 ID 的优先级：
            //   1. 配置里绑定的（面板上选定的）—— 用户明确指定过，最算数
            //   2. 客户端传的（当前打开的窗口）
            //   3. 「最近修改的会话文件」反推 —— 兜底，可能猜错
            //
            // 三种都要在「活着的会话」里才算数 ——
            // 发给一个已经关掉的会话，DSH 会报 session not found。
            const live = ctx.sessions.list().map((item) => String(item.id || ''))
            const bound = readBoundSessionId()
            const fromClient = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            const candidates = [bound, fromClient, currentSessionId()]
            const sessionId = candidates.find((id) => id && live.includes(id)) || ''
            if (!sessionId) {
              return sendJson(res, 200, {
                ok: false,
                message: live.length
                  ? `找不到当前会话（候选：${live.slice(0, 3).join('、')}）`
                  : '当前没有活着的会话'
              })
            }
            const mode = body.mode === 'steer' ? 'steer' : 'queue'
            try {
              const result = await ctx.sessionController.prompt(
                {
                  requestId: `voice-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`,
                  sessionId,
                  mode,
                  content: [{ type: 'text', text }]
                },
                new AbortController().signal
              )
              return sendJson(res, 200, { ok: true, mode, sessionId, result })
            } catch (error) {
              return sendJson(res, 200, {
                ok: false,
                mode,
                sessionId,
                message: error && error.message ? String(error.message) : String(error)
              })
            }
          }
          // 当前会话 ID —— 客户端插话发送时要用（prompt 必须指定会话）
          if (req.method === 'GET' && url.startsWith('/api/voice-standby/session')) {
            const live = ctx.sessions.list().map((item) => String(item.id || ''))
            const bound = readBoundSessionId()
            const guessed = currentSessionId()
            return sendJson(res, 200, {
              ok: true,
              // 绑定优先；没绑定就用最近活动的那个
              sessionId: live.includes(bound) ? bound : live.includes(guessed) ? guessed : '',
              bound: live.includes(bound) ? bound : '',
              sessions: live.map((id) => {
                const item = ctx.sessions.list().find((x) => String(x.id || '') === id)
                return {
                  id,
                  cwd: item && item.header ? String(item.header.cwd || '') : '',
                  createdAt: item && item.header ? Number(item.header.createdAt) || 0 : 0
                }
              })
            })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/ack')) {
            const raw = await readBody(req)
            let seq = 0
            try {
              seq = Number(JSON.parse(raw || '{}').seq) || 0
            } catch {
              return sendJson(res, 400, { ok: false, message: 'bad json' })
            }
            const ok = writeJson(cfg.ackPath, { seq, at: Date.now() })
            return sendJson(res, ok ? 200 : 500, { ok, seq })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/voice-turn')) {
            const ok = writeJson(path.join(VOICE, 'voice_turn.json'), { at: Date.now() })
            return sendJson(res, ok ? 200 : 500, { ok })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/followup-off')) {
            // 你开始打字了就说明这轮不打算说话：删掉窗口标记，监听那边看到就退出免唤醒
            try {
              fs.rmSync(path.join(VOICE, 'followup.flag'), { force: true })
            } catch {
              /* 本来就没有也无所谓 */
            }
            return sendJson(res, 200, { ok: true, state: voiceState() })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/diag')) {
            const raw = await readBody(req)
            let payload = null
            try {
              payload = JSON.parse(raw || '{}')
            } catch {
              return sendJson(res, 400, { ok: false, message: 'bad json' })
            }
            const ok = writeJson(path.join(VOICE, 'diag.json'), payload)
            return sendJson(res, ok ? 200 : 500, { ok })
          }
          if (req.method === 'GET' && url.startsWith('/api/voice-standby/status')) {
            return sendJson(res, 200, {
              ok: true,
              listening: kids.listen !== null,
              listeningPid: kids.listen ? kids.listen.pid : null,
              speaking: kids.speak !== null,
              speakingPid: kids.speak ? kids.speak.pid : null,
              state: voiceState(),
              device: childDevice,
              packageDir: PKG_DIR,
              pythonExe: cfg.pythonExe,
              autoStart: cfg.autoStart,
              speakEnabled: cfg.speakEnabled,
              ...health()
            })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/start')) {
            startAll(cfg, true)
            return sendJson(res, 200, { ok: true, status: health() })
          }
          if (req.method === 'POST' && url.startsWith('/api/voice-standby/stop')) {
            return sendJson(res, 200, { ok: true, stopped: stopAll(), status: health() })
          }
          return sendJson(res, 404, { ok: false, message: 'not found' })
        } catch (err) {
          return sendJson(res, 500, {
            ok: false,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }
    })
  )
}
