/**
 * 语音助手面板 —— Host 半。
 *
 * 面板画在浏览器（Client 半），但「读插件自己的文件」浏览器做不了：
 *   - 最近识别记录在 dsh-voice-standby/voice/transcript.log 里；
 *   - 配置要写回 dsh-voice-standby/voice/voice.json、voice/kw_raw.txt，
 *     以及 voice_listen.py 里 --silence-time 的默认值；唤醒词变了还要用
 *     voice/make_keywords.py 重新生成 voice/keywords.txt。
 *
 * 所以这一半只开三个只针对这个插件的接口：
 *   GET  /api/voice-assistant-panel/config      读当前配置
 *   POST /api/voice-assistant-panel/config      写配置（唤醒词变了就重生成 keywords.txt）
 *   GET  /api/voice-assistant-panel/transcript  读最近识别记录
 *
 * 边界（刻意收窄）：
 *   - 只碰 dsh-voice-standby 这一个插件目录里的 voice/ 与 models/，别的目录一律不读；
 *   - 只改上面那几个文件里的配置项，不改 dsh-voice-standby 的 JS 源码，也不改
 *     voice_listen.py 的逻辑（只改 argparse 的默认值那一行）；
 *   - 不启动、不停止、不代替任何语音进程——那是 dsh-voice-standby 自己的接口的事；
 *   - 实时状态与最新识别文本由浏览器直接读 dsh-voice-standby 自己的
 *     /api/voice-bridge/status 与 /api/voice-bridge/latest，这一半不重复代理。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dataDir } from './lib/data-dir.js'
import { checkModel, repairModel, readProgress, sources as modelSources } from './lib/model-manager.js'
import { Notifier } from './lib/notify.js'

/** 本文件所在目录 = 包根。 */
const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 需要的宿主服务。 */
export const inject = ['webServer']


/** 本插件自己的接口前缀（与 dsh-voice-standby 的 /api/voice-bridge 不冲突）。 */
const PREFIX = '/api/voice-standby/panel'

/** dsh-voice-standby 里放配置与脚本的子目录。 */
const VOICE_DIR = 'voice'

/** 包内的 voice/ 目录 —— Python 脚本在这儿（只读）。 */
const PKG_VOICE = path.join(HERE, VOICE_DIR)
/** 包根 —— 模型在这儿（只读）。 */
const PKG_ROOT = HERE

/**
 * 用户数据目录（可写）：配置、日志、缓存、状态。
 * 与包内目录分开 —— pnpm 安装时包里的文件是硬链接到全局 store 的，
 * 原地写会污染 store，插件升级还会把用户改过的配置还原。
 */
const DATA_DIR = dataDir()

/** 唤醒词模型目录（make_keywords.py 要用它的 tokens.txt）。 */
const KWS_MODEL_DIR = path.join('models', 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01')

/** 最近识别记录最多读多少行。 */
const TRANSCRIPT_LIMIT = 50

/** 音色下拉的候选项：msedge-tts 的中文音色（与 dsh-voice-standby README 列的一致）。 */
const VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（女声）' },
  { id: 'zh-CN-YunxiNeural', label: '云希（年轻男声）' },
  { id: 'zh-CN-YunjianNeural', label: '云健（成熟男声）' },
  { id: 'zh-CN-YunyangNeural', label: '云扬（播报）' }
]

/** 配置文件里没有写时的兜底值（与 dsh-voice-standby 脚本里的默认值一致）。 */
const DEFAULTS = {
  silenceTime: 2.5,
  followupSeconds: 25,
  confirmSeconds: 2,
  maxChars: 600,
  rate: '+0%',
  voice: 'zh-CN-XiaoxiaoNeural'
}

/** 允许的取值范围，防止一个手滑的输入把插件写坏。 */
const LIMITS = {
  silenceTime: { min: 0.3, max: 10 },
  followupSeconds: { min: 0, max: 120 },
  confirmSeconds: { min: 0, max: 60 },
  maxChars: { min: 50, max: 5000 },
  ratePercent: { min: -90, max: 100 }
}

function firstLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const line = lines.length ? lines[lines.length - 1] : ''
  return line.length > 400 ? line.slice(0, 400) : line
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 先写临时文件再改名：写到一半崩了也不会把配置写成半截。 */
function writeFileAtomic(file, content) {
  const tmp = file + '.tmp'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}

/** DSH 自带的 Python：优先 dsh-primary-runtime，再看别的 runtime 目录。 */
function findPython() {
  const root = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
  const exeIn = (dir) => path.join(root, dir, 'dependencies', 'python', 'python.exe')
  const preferred = exeIn('dsh-primary-runtime')
  try {
    if (fs.existsSync(preferred)) return preferred
  } catch {
    /* 没有就往下找 */
  }
  try {
    for (const dir of fs.readdirSync(root)) {
      const exe = exeIn(dir)
      if (fs.existsSync(exe)) return exe
    }
  } catch {
    /* 没有 runtime 目录就走兜底路径 */
  }
  return preferred
}

/** 一个目录是不是本插件的目录（有 voice/voice_listen.py 就算）。 */
function isBridgeDir(dir) {
  if (typeof dir !== 'string' || dir === '') return false
  try {
    // 数据目录里有配置就算数；脚本在包里，不在这儿。
    return fs.existsSync(path.join(dir, 'voice.json')) ||
      fs.existsSync(path.join(dir, 'kw_raw.txt'))
  } catch {
    return false
  }
}

/**
 * 找出用户数据目录。
 *
 * 配置、日志、缓存、状态都在这儿（~/.dsh/dsh-voice-standby）。
 * 脚本和模型在包里，是只读的 —— 用 PKG_VOICE / KWS_MODEL_DIR 直接定位。
 */
function resolveBridgeDir(hint) {
  const candidates = []
  candidates.push(DATA_DIR)
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir !== '') {
    candidates.push(path.join(profileDir, 'node_modules', 'dsh-voice-standby', VOICE_DIR))
  }
  if (typeof hint === 'string' && hint.trim() !== '') candidates.push(hint.trim())
  for (const dir of candidates) {
    if (isBridgeDir(dir)) return dir
  }
  // 数据目录还没建（首次启动、Host 还没跑 apply）—— 那就用它，
  // Node 侧 apply() 会把默认配置搬过去。
  return DATA_DIR
}

/** voice/voice.json 里的当前值（只挑面板要用的那几个键）。 */
function readVoiceConfig(dir) {
  const raw = readJson(path.join(dir, 'voice.json'))
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const followup = Number(cfg.followup_seconds)
  return {
    voice: typeof cfg.voice === 'string' ? cfg.voice : DEFAULTS.voice,
    rate: typeof cfg.rate === 'string' ? cfg.rate : DEFAULTS.rate,
    followupSeconds: Number.isFinite(followup) ? followup : DEFAULTS.followupSeconds,
    wakeResponse: typeof cfg.wake_response === 'string' ? cfg.wake_response : '',
    maxChars: Number.isFinite(Number(cfg.max_chars)) && Number(cfg.max_chars) > 40
      ? Number(cfg.max_chars)
      : DEFAULTS.maxChars,
    hasFx: typeof cfg.fx === 'string' && cfg.fx !== '',
    hasMaxChars: Number.isFinite(Number(cfg.max_chars))
  }
}

/**
 * voice/kw_raw.txt 里的唤醒词。
 * 格式是一行一条：`你好小杨 @你好小杨`，可选的 `:增益 #阈值` 会被保留。
 */
function readWakePhrase(dir) {
  let raw = ''
  try {
    raw = fs.readFileSync(path.join(dir, 'kw_raw.txt'), 'utf8')
  } catch {
    return { raw: '', phrase: '', extras: [] }
  }
  const line = raw
    .split(/\r?\n/)
    .map((text) => text.trim())
    .find((text) => text !== '' && !text.startsWith('#')) || ''
  const tokens = line.split(/\s+/).filter(Boolean)
  const extras = tokens.filter((token) => token.startsWith(':') || token.startsWith('#'))
  const words = tokens.filter(
    (token) => !token.startsWith(':') && !token.startsWith('#') && !token.startsWith('@')
  )
  return { raw, phrase: words.join('').replace(/_/g, ' ').trim(), extras }
}

/** voice_listen.py 里 argparse 的默认值（面板只关心 silence-time，其余留着备用）。 */
function readListenDefaults(dir) {
  let source = ''
  try {
    source = fs.readFileSync(path.join(PKG_VOICE, 'voice_listen.py'), 'utf8')
  } catch {
    return {}
  }
  const out = {}
  const pattern = /ap\.add_argument\(\s*["'](--[a-z0-9-]+)["'][^)]*?default=([-+]?[0-9]*\.?[0-9]+)/g
  let match = pattern.exec(source)
  while (match !== null) {
    out[match[1].slice(2)] = Number(match[2])
    match = pattern.exec(source)
  }
  return out
}

/**
 * 读「发送前等待」的秒数。
 *
 * 存在 voice.json 里（confirm_seconds），不写在代码里 ——
 * 早先的做法是直接改 lib/client.js 的 CONFIRM_SECONDS 常量，
 * 那等于改包里的源码：要重启插件才生效，还把 git 工作区弄脏。
 */
function readConfirmSeconds(dir) {
  const cfg = readJson(path.join(dir, 'voice.json'))
  const value = Number(cfg && cfg.confirm_seconds)
  if (Number.isFinite(value)) {
    return clamp(Math.round(value), LIMITS.confirmSeconds.min, LIMITS.confirmSeconds.max)
  }
  return DEFAULTS.confirmSeconds
}

/** 写回 voice/voice.json：只改面板管的键，其余（fx、max_chars）原样保留。 */
function writeVoiceConfig(dir, patch) {
  const file = path.join(dir, 'voice.json')
  const current = readJson(file)
  const before = current && typeof current === 'object' ? current : {}
  const next = { ...before }
  if (typeof patch.voice === 'string' && patch.voice.trim() !== '') next.voice = patch.voice.trim()
  if (typeof patch.rate === 'string' && patch.rate.trim() !== '') next.rate = patch.rate.trim()
  if (Number.isFinite(Number(patch.followupSeconds))) {
    next.followup_seconds = clamp(
      Math.round(Number(patch.followupSeconds)),
      LIMITS.followupSeconds.min,
      LIMITS.followupSeconds.max
    )
  }
  // 空串是合法值（= 回到原来的「叮」声），所以只看类型不看非空。
  if (typeof patch.wakeResponse === 'string') {
    next.wake_response = patch.wakeResponse.trim().slice(0, 40)
  }
  if (Number.isFinite(Number(patch.maxChars))) {
    next.max_chars = clamp(
      Math.round(Number(patch.maxChars)),
      LIMITS.maxChars.min,
      LIMITS.maxChars.max
    )
  }
  // 「发送前等待」的秒数：0 = 立即发送
  if (Number.isFinite(Number(patch.confirmSeconds))) {
    next.confirm_seconds = clamp(
      Math.round(Number(patch.confirmSeconds)),
      LIMITS.confirmSeconds.min,
      LIMITS.confirmSeconds.max
    )
  }
  // 值没变就不动这个文件，免得白改一遍格式。
  const changed =
    next.voice !== before.voice || next.rate !== before.rate ||
    next.followup_seconds !== before.followup_seconds ||
    next.wake_response !== before.wake_response ||
    next.max_chars !== before.max_chars ||
    next.confirm_seconds !== before.confirm_seconds
  if (changed) writeFileAtomic(file, JSON.stringify(next))
  return { changed, next }
}

/** 写回 voice/kw_raw.txt：新的词 + 原来的 :增益/#阈值 + 新的 @显示名。 */
function writeWakePhrase(dir, phrase, extras) {
  const file = path.join(dir, 'kw_raw.txt')
  const kept = (Array.isArray(extras) ? extras : []).filter(
    (token) => token.startsWith(':') || token.startsWith('#')
  )
  const line = [phrase, ...kept, `@${phrase}`].join(' ')
  writeFileAtomic(file, line + '\n')
  return line
}

/** 改 voice_listen.py 里 --silence-time 的默认值（只改这一个数字，别的一行不动）。 */
function patchSilenceTime(dir, seconds) {
  const file = path.join(PKG_VOICE, 'voice_listen.py')
  let source = ''
  try {
    source = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: false, message: '找不到 voice_listen.py' }
  }
  const pattern = /(ap\.add_argument\(\s*["']--silence-time["'][^)]*?default=)([-+]?[0-9]*\.?[0-9]+)/
  if (!pattern.test(source)) {
    return { ok: false, message: 'voice_listen.py 里找不到 --silence-time 的默认值' }
  }
  writeFileAtomic(file, source.replace(pattern, `$1${seconds}`))
  return { ok: true }
}

/** 跑 make_keywords.py 重新生成 voice/keywords.txt（唤醒词改了才需要）。 */
function regenerateKeywords(dir) {
  const python = findPython()
  const script = path.join(PKG_VOICE, 'make_keywords.py')
  const tokens = path.join(PKG_ROOT, KWS_MODEL_DIR, 'tokens.txt')
  const out = path.join(dir, 'keywords.txt')
  if (!fs.existsSync(script)) return Promise.resolve({ ok: false, message: '找不到 make_keywords.py' })
  if (!fs.existsSync(tokens)) return Promise.resolve({ ok: false, message: '找不到唤醒词模型的 tokens.txt' })
  if (!fs.existsSync(python)) {
    return Promise.resolve({ ok: false, message: '找不到 DSH 自带的 Python：' + python })
  }
  return new Promise((resolve) => {
    execFile(
      python,
      [script, tokens, out],
      {
        cwd: PKG_VOICE,
        timeout: 60_000,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          // 告诉 Python 数据目录在哪儿
          VOICE_DATA_DIR: DATA_DIR,
          VOICE_PKG_DIR: PKG_VOICE
        }
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, message: firstLine(stderr) || firstLine(stdout) || error.message })
          return
        }
        resolve({ ok: true, message: firstLine(stdout) || '已重新生成 keywords.txt' })
      }
    )
  })
}

/**
 * 跑 wake_response.py --generate 重新合成唤醒回应音频。
 * 回应短语改了就要重生成，否则唤醒时播的还是上一句。
 */
function regenerateWakeResponse(dir) {
  const python = findPython()
  const script = path.join(PKG_VOICE, 'wake_response.py')
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, message: '找不到 wake_response.py（这个插件版本没有唤醒回应功能）' })
  }
  if (!fs.existsSync(python)) {
    return Promise.resolve({ ok: false, message: '找不到 DSH 自带的 Python：' + python })
  }
  return new Promise((resolve) => {
    execFile(
      python,
      [script, '--generate'],
      {
        cwd: PKG_VOICE,
        timeout: 90_000,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          // 告诉 Python 数据目录在哪儿
          VOICE_DATA_DIR: DATA_DIR,
          VOICE_PKG_DIR: PKG_VOICE
        }
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, message: firstLine(stderr) || firstLine(stdout) || error.message })
          return
        }
        resolve({ ok: true, message: firstLine(stdout) || '已生成唤醒回应音频' })
      }
    )
  })
}

/**
 * 试听唤醒回应：跑 `python wake_response.py --play [短语]`。
 * 播放必须由 Python 侧做 —— Node 里没有 winmm 绑定，
 * 而 winsound.PlaySound 播 mp3 会静默失败（已验证）。
 *
 * 传短语就能试听「还没保存」的值 —— 改完先听再存。
 */
function playWakeResponse(dir, phrase) {
  const python = findPython()
  const script = path.join(PKG_VOICE, 'wake_response.py')
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, message: '找不到 wake_response.py（这个插件版本没有唤醒回应功能）' })
  }
  if (!fs.existsSync(python)) {
    return Promise.resolve({ ok: false, message: '找不到 DSH 自带的 Python：' + python })
  }
  const args = [script, '--play']
  if (typeof phrase === 'string') args.push(phrase)
  return new Promise((resolve) => {
    execFile(
      python,
      args,
      {
        cwd: PKG_VOICE,
        timeout: 90_000,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          // 告诉 Python 数据目录在哪儿
          VOICE_DATA_DIR: DATA_DIR,
          VOICE_PKG_DIR: PKG_VOICE
        }
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, message: firstLine(stderr) || firstLine(stdout) || error.message })
          return
        }
        resolve({ ok: true, message: firstLine(stdout) || '已试听' })
      }
    )
  })
}

/**
 * 音色或语速变了就重新生成预设回应音频（覆盖包里那份）。
 * 没变的话 Python 侧会直接跳过，不联网、不等合成。
 */
function refreshWakePresets(dir) {
  const python = findPython()
  const script = path.join(PKG_VOICE, 'wake_response.py')
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, message: '找不到 wake_response.py（这个插件版本没有唤醒回应功能）' })
  }
  if (!fs.existsSync(python)) {
    return Promise.resolve({ ok: false, message: '找不到 DSH 自带的 Python：' + python })
  }
  return new Promise((resolve) => {
    execFile(
      python,
      [script, '--refresh-presets'],
      {
        cwd: PKG_VOICE,
        timeout: 180_000,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          // 告诉 Python 数据目录在哪儿
          VOICE_DATA_DIR: DATA_DIR,
          VOICE_PKG_DIR: PKG_VOICE
        }
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, message: firstLine(stderr) || firstLine(stdout) || error.message })
          return
        }
        resolve({ ok: true, message: firstLine(stdout) || '预设音频已是最新' })
      }
    )
  })
}

/** voice/transcript.log 的最后若干行：每行形如 `22:56:42 [7.5s] 说的话`。 */
function readTranscript(dir, limit) {
  let raw = ''
  try {
    raw = fs.readFileSync(path.join(dir, 'transcript.log'), 'utf8')
  } catch {
    return []
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
  const max = Math.max(1, Math.min(TRANSCRIPT_LIMIT, Number(limit) || TRANSCRIPT_LIMIT))
  return lines.slice(-max)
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
      if (data.length > 64 * 1024) {
        finish('')
        req.destroy()
      }
    })
    req.on('end', () => finish(data))
    req.on('error', () => finish(''))
  })
}

/** 把面板提交的表单收敛成合法值。 */
function normalizeForm(body) {
  const out = {}
  const wake = typeof body.wakePhrase === 'string' ? body.wakePhrase.trim() : ''
  if (wake !== '') out.wakePhrase = wake.slice(0, 40)
  const voice = typeof body.voice === 'string' ? body.voice.trim() : ''
  if (voice !== '') out.voice = voice
  const rate = typeof body.rate === 'string' ? body.rate.trim() : ''
  if (rate !== '') {
    const percent = Number(rate.replace('%', '').trim())
    if (Number.isFinite(percent)) {
      const bounded = clamp(Math.round(percent), LIMITS.ratePercent.min, LIMITS.ratePercent.max)
      out.rate = `${bounded >= 0 ? '+' : ''}${bounded}%`
    }
  } else if (Number.isFinite(Number(body.rate))) {
    const bounded = clamp(Math.round(Number(body.rate)), LIMITS.ratePercent.min, LIMITS.ratePercent.max)
    out.rate = `${bounded >= 0 ? '+' : ''}${bounded}%`
  }
  const followup = Number(body.followupSeconds)
  if (Number.isFinite(followup)) {
    out.followupSeconds = clamp(Math.round(followup), LIMITS.followupSeconds.min, LIMITS.followupSeconds.max)
  }
  const silence = Number(body.silenceTime)
  if (Number.isFinite(silence)) {
    out.silenceTime = clamp(Number(silence.toFixed(2)), LIMITS.silenceTime.min, LIMITS.silenceTime.max)
  }
  const confirm = Number(body.confirmSeconds)
  if (Number.isFinite(confirm)) {
    out.confirmSeconds = clamp(Math.round(confirm), LIMITS.confirmSeconds.min, LIMITS.confirmSeconds.max)
  }
  if (typeof body.wakeResponse === 'string') {
    out.wakeResponse = body.wakeResponse.trim().slice(0, 40)
  }
  const maxChars = Number(body.maxChars)
  if (Number.isFinite(maxChars)) {
    out.maxChars = clamp(Math.round(maxChars), LIMITS.maxChars.min, LIMITS.maxChars.max)
  }
  return out
}

/**
 * 朗读状态与手动停止。
 *
 * speak 进程放音时会每 50ms 刷新一次 speaking.flag 的时间戳，
 * 所以「1.5 秒内被改过」= 正在放音。
 *
 * 停止用**双写**（跟 Python 侧一个规矩）：
 *   事件 —— 马上通知对方（Node 侧用 koffi 调 Win32 的 SetEvent）
 *   文件 —— 留痕，进程崩了也能查到最后状态
 */
const SPEAK_FLAG = path.join(DATA_DIR, 'speaking.flag')
const STOP_FLAG = path.join(DATA_DIR, 'stop_speaking.flag')

/** 停止通知器（Node 侧发 Win32 命名事件）。 */
let stopNotifier = null

/** 正在放音吗？ */
function isSpeaking() {
  try {
    return Date.now() - fs.statSync(SPEAK_FLAG).mtimeMs < 1500
  } catch {
    return false
  }
}

/**
 * 让朗读停下来。
 *
 * 事件 + 文件双写：
 *   事件让 speak 进程立刻知道（毫秒级）
 *   文件留着，进程崩了也能看出「当时让它停过」
 *
 * speak 侧开播前会清残留，所以空闲时点这个也不会误伤下一段。
 *
 * @returns {{ ok: boolean, wasSpeaking: boolean }}
 */
function stopSpeaking() {
  const wasSpeaking = isSpeaking()
  let fired = false
  try {
    if (!stopNotifier) {
      stopNotifier = new Notifier('stop_speaking')
    }
    fired = stopNotifier.fire()
  } catch (error) {
    // 事件发不了就靠文件 —— speak 那边 50ms 内也会看见
    console.warn('[dsh-voice-standby] 停止事件发不出去，改用文件：', error)
  }
  try {
    fs.writeFileSync(STOP_FLAG, String(Date.now()), 'utf8')
    return { ok: true, wasSpeaking, notified: fired }
  } catch (error) {
    return {
      ok: false,
      wasSpeaking,
      notified: fired,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * Fish Audio 的 API key 单独存一个文件，不跟 voice.json 混在一起。
 *
 * 为什么不放 voice.json：
 *   voice.json 里的其它键（音色、语速）都不是敏感信息，但 key 是。
 *   分开放，以后导出配置、贴日志、备份都更安全。
 *   文件在数据目录（~/.dsh/dsh-voice-standby/），卸载时随目录一起清掉。
 */
const FISH_KEY_FILE = 'fish_api_key.txt'

/** 读 Fish Audio 的 API key（没有就返回空串）。 */
function readFishKey(dir) {
  try {
    return fs.readFileSync(path.join(dir, FISH_KEY_FILE), 'utf8').trim()
  } catch {
    return ''
  }
}

/** 写 Fish Audio 的 API key（空串 = 删掉这个文件）。 */
function writeFishKey(dir, key) {
  const file = path.join(dir, FISH_KEY_FILE)
  const value = String(key || '').trim()
  if (!value) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* 忽略 */
    }
    return
  }
  writeFileAtomic(file, value + '\n')
}

/**
 * 读 Fish Audio 的配置。
 *
 * TTS 模型（model 头）是固定枚举；音色模型 ID（reference_id）从音色库选。
 */
function readFishConfig(dir) {
  const cfg = readJson(path.join(dir, 'voice.json')) || {}
  return {
    provider: String(cfg.tts_provider || 'edge').trim() || 'edge',
    model: String(cfg.fish_model || 's3-pro-free').trim() || 's3-pro-free',
    referenceId: String(cfg.fish_reference_id || '').trim(),
    language: String(cfg.fish_language || '').trim(),
    speed: Number(cfg.fish_speed),
    apiKey: readFishKey(dir)
  }
}

/**
 * 写 Fish Audio 的配置。
 *
 * key 单独存文件；其余写 voice.json。
 */
function writeFishConfig(dir, patch) {
  const file = path.join(dir, 'voice.json')
  const current = readJson(file)
  const before = current && typeof current === 'object' ? current : {}
  const next = { ...before }
  if (typeof patch.provider === 'string') {
    const value = patch.provider.trim().toLowerCase()
    next.tts_provider = value === 'fish' ? 'fish' : 'edge'
  }
  if (typeof patch.model === 'string' && patch.model.trim() !== '') {
    next.fish_model = patch.model.trim()
  }
  if (typeof patch.referenceId === 'string') {
    next.fish_reference_id = patch.referenceId.trim()
  }
  if (typeof patch.language === 'string') {
    next.fish_language = patch.language.trim()
  }
  if (Number.isFinite(Number(patch.speed))) {
    next.fish_speed = clamp(Number(patch.speed), 0.5, 2.0)
  }
  writeFileAtomic(file, JSON.stringify(next))
  if (typeof patch.apiKey === 'string') writeFishKey(dir, patch.apiKey)
}

/** Fish Audio 支持的 TTS 模型（model 头）。 */
const FISH_TTS_MODELS = [
  's3-pro-free',
  's3-pro',
  's2.1-pro-free',
  's2.1-pro',
  's2-pro',
  's1',
  'drama-3'
]

/**
 * 拉 Fish Audio 的音色模型列表。
 *
 * GET /model —— 列音色库。**不消耗额度**（计费只有合成和克隆）。
 *
 * 注意路径不带 /v1（文档 OpenAPI 里写的就是 get /model）。
 * 带 /v1 会 404。
 *
 * @param {string} apiKey
 * @param {string} search - 可选，搜标题/描述/标签
 * @returns {Promise<{ok: boolean, models: object[], message: string}>}
 */
async function listFishModels(apiKey, search) {
  if (!apiKey) return { ok: false, models: [], message: '没填 API key' }
  const query = new URLSearchParams({ page_size: '100', page_number: '1' })
  if (search) query.set('title', String(search))
  const request = new URL('https://api.fish.audio/model?' + query.toString())
  try {
    const response = await fetch(request, {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }
    })
    if (!response.ok) {
      const body = await response.text()
      return {
        ok: false,
        models: [],
        message: `HTTP ${response.status}：${body.slice(0, 160)}`
      }
    }
    const data = await response.json()
    const items = Array.isArray(data && data.items) ? data.items : []
    return {
      ok: true,
      models: items.map((item) => ({
        id: String(item._id || ''),
        title: String(item.title || ''),
        type: String(item.type || ''),
        state: String(item.state || ''),
        languages: Array.isArray(item.languages) ? item.languages : [],
        description: String(item.description || '').slice(0, 120),
        author: item.author && item.author.nickname ? String(item.author.nickname) : ''
      })),
      total: Number(data && data.total) || items.length,
      message: ''
    }
  } catch (error) {
    return {
      ok: false,
      models: [],
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 挂载本插件的三个接口。
 * 路由只服务 dsh-voice-standby 的配置文件与 transcript.log，别的请求一律 404。
 */
export function apply(ctx) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: async (req, res) => {
        const url = String(req.url ?? '')
        const pathname = url.split('?')[0]
        try {
          // 和 dsh-voice-standby 一样：只接同源的界面请求。
          const origin = String(req.headers.origin || '')
          if (
            origin &&
            !/^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|tauri:\/\/|app:\/\/)/i.test(origin)
          ) {
            return sendJson(res, 403, { ok: false, message: 'cross-origin request blocked' })
          }

          if (req.method === 'GET' && pathname === PREFIX + '/config') {
            const query = new URLSearchParams(url.split('?')[1] || '')
            const dir = resolveBridgeDir(query.get('packageDir') || undefined)
            if (dir === null) {
              return sendJson(res, 200, {
                ok: false,
                found: false,
                code: 'notFound',
                message: '没有找到 dsh-voice-standby 插件目录'
              })
            }
            const wake = readWakePhrase(dir)
            const listen = readListenDefaults(dir)
            const voice = readVoiceConfig(dir)
            // 当前用的音色不一定在候选表里（用户可能手改过 voice.json），补一条免得下拉框对不上。
            const voices = VOICES.slice()
            if (voice.voice !== '' && !voices.some((item) => item.id === voice.voice)) {
              voices.unshift({ id: voice.voice, label: '当前音色' })
            }
            return sendJson(res, 200, {
              ok: true,
              found: true,
              packageDir: dir,
              voice,
              wake: { phrase: wake.phrase, raw: wake.raw },
              listen: {
                silence_time: Number.isFinite(listen['silence-time'])
                  ? listen['silence-time']
                  : DEFAULTS.silenceTime
              },
              confirm: {
                seconds: readConfirmSeconds(dir)
              },
              voices
            })
          }

          // 试听当前的唤醒回应（合成 + 播放），让用户能自己听、自己调。
          if (req.method === 'POST' && pathname === PREFIX + '/preview') {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              return sendJson(res, 400, { ok: false, message: 'bad json' })
            }
            const dir = resolveBridgeDir(body.packageDir)
            if (dir === null) {
              return sendJson(res, 200, { ok: false, code: 'notFound', message: '没有找到 dsh-voice-standby 插件目录' })
            }
            const preview = await playWakeResponse(dir, body.wakeResponse)
            return sendJson(res, 200, {
              ok: preview.ok,
              code: preview.ok ? 'previewed' : 'previewFailed',
              message: preview.message
            })
          }

          // Fish Audio：读配置 / 写配置 / 拉音色列表
          if (req.method === 'GET' && pathname === PREFIX + '/fish') {
            const query = new URLSearchParams(url.split('?')[1] || '')
            const dir = resolveBridgeDir(query.get('packageDir') || undefined)
            return sendJson(res, 200, {
              ok: true,
              config: readFishConfig(dir),
              models: FISH_TTS_MODELS
            })
          }

          if (req.method === 'POST' && pathname === PREFIX + '/fish') {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              body = {}
            }
            const dir = resolveBridgeDir(body.packageDir)
            writeFishConfig(dir, body)
            return sendJson(res, 200, { ok: true, config: readFishConfig(dir) })
          }

          if (req.method === 'POST' && pathname === PREFIX + '/fish/models') {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              body = {}
            }
            const dir = resolveBridgeDir(body.packageDir)
            const key = body.apiKey || readFishKey(dir)
            const result = await listFishModels(key, body.search)
            return sendJson(res, result.ok ? 200 : 500, result)
          }

          // 朗读状态：正在放音吗（面板要据此显示「停止朗读」按钮）
          if (req.method === 'GET' && pathname === PREFIX + '/speaking') {
            return sendJson(res, 200, { ok: true, speaking: isSpeaking() })
          }

          // 手动停止朗读 —— 面板上的「停止朗读」按钮
          if (req.method === 'POST' && pathname === PREFIX + '/stop-speak') {
            const result = stopSpeaking()
            return sendJson(res, result.ok ? 200 : 500, { ...result, speaking: false })
          }

          // 模型状态：缺文件、占位文件、只有压缩包没解压 —— 都要能看出来。
          if (req.method === 'GET' && pathname === PREFIX + '/models') {
            return sendJson(res, 200, { ...checkModel(), progress: readProgress(DATA_DIR) })
          }

          // 修复模型：优先用本机已有的压缩包（不联网），否则从镜像/源头下载。
          if (req.method === 'POST' && pathname === PREFIX + '/models/repair') {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              body = {}
            }
            const sourceId = typeof body.source === 'string' ? body.source : ''
            const result = await repairModel(sourceId, DATA_DIR)
            return sendJson(res, result.ok ? 200 : 500, { ...result, state: checkModel() })
          }

          // 保存配置：写回各处的配置文件。
          if (req.method === 'POST' && pathname === PREFIX + '/config') {
            const raw = await readBody(req)
            let body = {}
            try {
              body = JSON.parse(raw || '{}')
            } catch {
              return sendJson(res, 400, { ok: false, message: 'bad json' })
            }
            const dir = resolveBridgeDir(body.packageDir)
            if (dir === null) {
              return sendJson(res, 200, {
                ok: false,
                code: 'notFound',
                message: '没有找到 dsh-voice-standby 插件目录'
              })
            }
            const form = normalizeForm(body)
            const changed = []
            const before = readVoiceConfig(dir)
            const beforeWake = readWakePhrase(dir)
            const beforeListen = readListenDefaults(dir)
            const beforeConfirm = readConfirmSeconds(dir)

            writeVoiceConfig(dir, form)
            const after = readVoiceConfig(dir)
            if (after.voice !== before.voice || after.rate !== before.rate ||
              after.followupSeconds !== before.followupSeconds ||
              readConfirmSeconds(dir) !== beforeConfirm) {
              changed.push('voice.json')
            }

            if (typeof form.wakePhrase === 'string' && form.wakePhrase !== beforeWake.phrase) {
              writeWakePhrase(dir, form.wakePhrase, beforeWake.extras)
              changed.push('kw_raw.txt')
            }

            if (
              Number.isFinite(form.silenceTime) &&
              form.silenceTime !== beforeListen['silence-time']
            ) {
              const patched = patchSilenceTime(dir, form.silenceTime)
              if (!patched.ok) {
                return sendJson(res, 200, {
                  ok: false,
                  code: 'patchFailed',
                  message: patched.message,
                  changed
                })
              }
              changed.push('voice_listen.py')
            }

            // 「发送前等待」的秒数已经跟着 writeVoiceConfig 一起写进 voice.json 了，
            // 不再单独改 lib/client.js 的源码常量。

            // 回应短语改了要重新合成音频，否则唤醒时播的还是上一句。
            let wakeResponse = null
            if (after.wakeResponse !== before.wakeResponse) {
              changed.push('voice.json')
              wakeResponse = await regenerateWakeResponse(dir)
            }

            // 音色/语速变了，随包分发的预设音频就对不上了 —— 重新生成覆盖。
            let presets = null
            if (after.voice !== before.voice || after.rate !== before.rate) {
              presets = await refreshWakePresets(dir)
            }

            // 唤醒词改了，keywords.txt 必须跟着重生成，否则监听进程还认旧词。
            let keywords = null
            if (changed.includes('kw_raw.txt')) {
              keywords = await regenerateKeywords(dir)
              if (!keywords.ok) changed.push('keywords.txt 生成失败')
            }

            return sendJson(res, 200, {
              ok: true,
              code:
                keywords && !keywords.ok
                  ? 'keywordsFailed'
                  : wakeResponse && !wakeResponse.ok
                    ? 'wakeResponseFailed'
                    : 'saved',
              changed,
              keywords,
              wakeResponse,
              presets,
              message:
                keywords && !keywords.ok
                  ? keywords.message
                  : wakeResponse && !wakeResponse.ok
                    ? wakeResponse.message
                    : '配置已保存，重启语音进程后生效'
            })
          }

          if (req.method === 'GET' && pathname === PREFIX + '/transcript') {
            const query = new URLSearchParams(url.split('?')[1] || '')
            const dir = resolveBridgeDir(query.get('packageDir') || undefined)
            if (dir === null) {
              return sendJson(res, 200, { ok: true, lines: [], found: false })
            }
            return sendJson(res, 200, {
              ok: true,
              found: true,
              lines: readTranscript(dir, query.get('limit'))
            })
          }

          return sendJson(res, 404, { ok: false, message: 'not found' })
        } catch (error) {
          return sendJson(res, 500, {
            ok: false,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
    })
  )
}
