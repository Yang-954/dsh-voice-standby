/**
 * 唤醒词模型管理：检查、解压、修复。
 *
 * 模型怎么分发：
 *   包里放一个压缩包 models/kws-models.tar.bz2（3.6MB，只含必需的 4 个文件）。
 *   压缩包是**唯一**的分发物 —— 逐个 onnx 文件不进版本库，
 *   仓库因此从 16MB 缩到 3.6MB。
 *
 * 模型怎么落地：
 *   首次启动自动解压到包内 models/<模型目录>/。
 *   解压出来的是**新建**文件，不会污染 pnpm store
 *   （store 里的是硬链接，覆盖已存在的硬链接才会污染；解压产物是新的）。
 *
 * 修复有且只有三个来源（不碰 HuggingFace）：
 *   1. local  —— 本机已有的压缩包（包内那份、之前下载保存的、用户自己放的）
 *   2. direct —— 直连我们的 git 仓库（raw.githubusercontent.com）
 *   3. mirror —— 国内镜像的 git 仓库（raw.gitmirror.com）
 *
 * 压缩包**不删**：解压完还留着，下次修复还能用。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import { execFile, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')

/** 包根目录。 */
export const pkgRoot = PKG_ROOT

/** 模型压缩包的文件名。 */
export const ARCHIVE_NAME = 'kws-models.tar.bz2'

/** 解压后的模型目录名（放在 models/ 下面）。 */
export const MODEL_SUBDIR = 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01'

/** 压缩包在包内的位置（只读资源）。 */
export const ARCHIVE_PATH = path.join(PKG_ROOT, 'models', ARCHIVE_NAME)

/**
 * 远程源（git 仓库直连 / 国内镜像）开关。
 *
 * 仓库已推上去（https://github.com/Yang-954/dsh-voice-standby），
 * 两个源都实测能拉到压缩包，所以打开。
 */
export const REMOTE_ENABLED = true

/** 唤醒要用的文件 —— 缺一个就唤醒不了。 */
export const REQUIRED_FILES = [
  'tokens.txt',
  'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx'
]

/**
 * 读出仓库地址，拼出 raw 下载 URL。
 *
 * 从 package.json 的 repository 字段取 —— 这样不用把用户名写死在代码里，
 * 换仓库只要改 package.json。
 *
 * @returns {{ owner: string, repo: string, branch: string } | null}
 */
function repoInfo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))
    const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
    if (typeof repo !== 'string' || !repo) return null
    // git+https://github.com/owner/repo.git  或  https://github.com/owner/repo
    const match = repo.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/)
    if (!match) return null
    const branch = typeof pkg.repository?.branch === 'string' ? pkg.repository.branch : 'main'
    return { owner: match[1], repo: match[2], branch }
  } catch {
    return null
  }
}

/**
 * 三个来源。
 *
 * 域名的坑（实测 2026-12-13，本机网络）：
 *   raw.githubusercontent.com  → Node 里 ECONNRESET（PowerShell 却能通，SChannel TLS 指纹不同）
 *   api.github.com            → 直连就通 ✅
 *   codeload.github.com       → 直连就通 ✅
 *   gitclone.com              → 502
 *   所以走 api.github.com 的 contents 端点（Accept: raw，直接返回原始字节）。
 *
 * @type {{id: string, label: string, kind: string, url: string | null}[]}
 */
export function sources() {
  const info = repoInfo()
  const api = info
    ? `https://api.github.com/repos/${info.owner}/${info.repo}/contents/models/${ARCHIVE_NAME}`
    : null
  // 国内镜像：实测 raw.gitmirror.com / ghfast.top / raw.kgithub.com 都连不上，
  // 只有 gh-proxy.com 能用。
  const mirror = info
    ? `https://gh-proxy.com/https://api.github.com/repos/${info.owner}/${info.repo}/contents/models/${ARCHIVE_NAME}`
    : null
  const list = [{ id: 'local', label: '本地压缩包', kind: 'local', url: null }]
  if (REMOTE_ENABLED) {
    list.push(
      { id: 'direct', label: 'git 仓库（直连）', kind: 'remote', url: api },
      { id: 'mirror', label: 'git 仓库（国内镜像）', kind: 'remote', url: mirror }
    )
  }
  return list
}

/** 模型解压后的目录。 */
export function modelDir() {
  return path.join(PKG_ROOT, 'models', MODEL_SUBDIR)
}

/**
 * 这个文件是不是「占位」而不是真正的模型文件。
 *
 * 三种坏情况：
 *   1. 不存在
 *   2. 0 字节（下载或解压中断）
 *   3. git-lfs 指针文件 —— 一段文本，不是权重
 *
 * @param {string} file
 * @returns {'missing' | 'empty' | 'pointer' | null} null = 好的
 */
export function placeholderReason(file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return 'missing'
  }
  if (!stat.isFile()) return 'missing'
  if (stat.size === 0) return 'empty'
  if (stat.size < 1024) {
    try {
      const head = fs.readFileSync(file, 'utf8').slice(0, 64)
      if (head.includes('git-lfs')) return 'pointer'
    } catch {
      /* 读不了就当它正常 */
    }
  }
  return null
}

/**
 * 模型状态。
 *
 * @returns {{
 *   ok: boolean, present: boolean, missing: string[], reasons: object,
 *   dir: string, archive: string | null, sources: object[]
 * }}
 */
export function checkModel() {
  const dir = modelDir()
  const missing = []
  const reasons = {}
  for (const name of REQUIRED_FILES) {
    const reason = placeholderReason(path.join(dir, name))
    if (reason) {
      missing.push(name)
      reasons[name] = reason
    }
  }
  return {
    ok: true,
    present: missing.length === 0,
    missing,
    reasons,
    dir,
    archive: missing.length ? findArchive() : null,
    sources: sources().map((source) => ({ id: source.id, label: source.label, kind: source.kind }))
  }
}

/**
 * 找本机已有的压缩包。
 *
 * 顺序：包内那份 → 数据目录里之前下载保存的 → 用户可能放的地方。
 * 找到就返回路径；压缩包**不删**，下次修复还能用。
 *
 * @param {string} dataDir - 数据目录（可写）
 * @returns {string | null}
 */
export function findArchive(dataDir) {
  const candidates = [
    ARCHIVE_PATH,
    dataDir ? path.join(dataDir, 'models', ARCHIVE_NAME) : null,
    dataDir ? path.join(dataDir, ARCHIVE_NAME) : null,
    path.join(PKG_ROOT, ARCHIVE_NAME),
    path.join(os.homedir(), 'Downloads', ARCHIVE_NAME),
    path.join(os.homedir(), 'Desktop', ARCHIVE_NAME),
    path.join(os.tmpdir(), ARCHIVE_NAME)
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) return file
    } catch {
      /* 忽略 */
    }
  }
  return null
}

/**
 * 解压压缩包，把模型文件放进模型目录。
 *
 * 只补「坏掉的那几个」—— 已经好的不动。
 * 写文件前先删目标：目标可能是 pnpm store 的硬链接，
 * 先删再拷就是新建独立文件，不会污染 store。
 *
 * @param {string} archive - 压缩包路径
 * @param {string} targetDir - 模型目录
 * @returns {{ ok: boolean, message: string, repaired: string[] }}
 */
export function extractArchive(archive, targetDir) {
  const work = path.join(os.tmpdir(), `dsh-voice-kws-${Date.now()}`)
  try {
    fs.mkdirSync(work, { recursive: true })
    // 解压
    try {
      execFileSync('tar', ['-xf', archive, '-C', work], { stdio: 'pipe' })
    } catch (error) {
      return { ok: false, message: `解压失败：${error.message}`, repaired: [] }
    }
    // 找到含 tokens.txt 的那一层
    const source = findModelDirIn(work)
    if (!source) {
      return { ok: false, message: '压缩包里没找到模型目录', repaired: [] }
    }
    // 补全
    const repaired = []
    for (const name of REQUIRED_FILES) {
      const from = path.join(source, name)
      const to = path.join(targetDir, name)
      if (!placeholderReason(to)) continue // 已经好了
      if (placeholderReason(from)) continue // 源里也没有
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true })
        // 先删再拷 —— 断开可能的硬链接，别污染 pnpm store
        try {
          fs.rmSync(to, { force: true })
        } catch {
          /* 删不掉就算了 */
        }
        fs.copyFileSync(from, to)
        repaired.push(name)
      } catch (error) {
        return { ok: false, message: `写入 ${name} 失败：${error.message}`, repaired }
      }
    }
    if (!repaired.length) {
      const state = checkModel()
      return {
        ok: state.present,
        message: state.present ? '模型已经完整' : `压缩包里没有需要的文件，还缺：${state.missing.join('、')}`,
        repaired
      }
    }
    return { ok: true, message: `已补全 ${repaired.length} 个文件`, repaired }
  } finally {
    try {
      fs.rmSync(work, { recursive: true, force: true })
    } catch {
      /* 临时目录清不掉就算了 */
    }
  }
}

/** 在解压出来的目录里找含 tokens.txt 的那一层。 */
function findModelDirIn(root) {
  let found = null
  const walk = (dir, depth) => {
    if (found || depth > 3) return
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (entries.some((entry) => entry.isFile() && entry.name === 'tokens.txt')) {
      found = dir
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), depth + 1)
        if (found) return
      }
    }
  }
  walk(root, 0)
  return found
}

/**
 * 用原生 https 发一个 GET 请求（不用 fetch）。
 *
 * 为什么不用 fetch（undici）：
 *   实测读 3.6MB 的响应体会断流（UND_ERR_SOCKET），
 *   原生 https 同样的请求能完整拿到。
 *
 * @param {string} url
 * @param {object} headers
 * @param {number | null} rangeStart - 起始字节（null = 不分段）
 * @param {number | null} rangeEnd - 结束字节
 * @returns {Promise<{status: number, headers: object, stream: import('node:stream').Readable}>}
 */
function httpsGet(url, headers, rangeStart = null, rangeEnd = null) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { ...headers, ...(rangeStart !== null ? { Range: `bytes=${rangeStart}-${rangeEnd}` } : {}) } },
      (response) => {
        // 3xx：手动跟随（redirect 目标也要用 https 模块）
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume()
          const next = new URL(response.headers.location, url).toString()
          httpsGet(next, headers, rangeStart, rangeEnd).then(resolve, reject)
          return
        }
        resolve({ status: response.statusCode, headers: response.headers, stream: response })
      }
    )
    request.on('error', reject)
    request.setTimeout(30_000, () => {
      request.destroy(new Error('连接超时'))
    })
  })
}

/**
 * 下载进度文件（面板轮询它显示进度）。
 * @param {string} dataDir
 * @returns {string}
 */
export function progressPath(dataDir) {
  return path.join(dataDir || os.tmpdir(), 'model_progress.json')
}

/**
 * 写下载进度。
 * @param {string} dataDir
 * @param {object} state - { source, label, downloaded, total, status, message }
 */
export function writeProgress(dataDir, state) {
  try {
    const file = progressPath(dataDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ ...state, at: Date.now() }), 'utf8')
  } catch {
    /* 进度写不进去不影响主流程 */
  }
}

/**
 * 读下载进度。
 * @param {string} dataDir
 */
export function readProgress(dataDir) {
  try {
    const file = progressPath(dataDir)
    if (!fs.existsSync(file)) return null
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    // 超过 10 分钟的进度算过期
    if (!data.at || Date.now() - data.at > 600_000) return null
    return data
  } catch {
    return null
  }
}

/**
 * 分段下载一个文件，断点续传。
 *
 * 实测：直连 API 域名下 3.6MB 要 117 秒，而且中途会 ECONNRESET。
 * 所以：
 *   - 每段 512KB
 *   - 断了从断点继续（不从头来）
 *   - 每段最多重试 3 次
 *
 * @param {string} url
 * @param {string} saveTo - 保存路径（流式写，能看到进度）
 * @param {(done: number, total: number) => void} onProgress
 * @param {number} timeoutMs - 整体超时
 * @returns {Promise<string | null>} 成功返回路径，失败返回 null
 */
export async function downloadArchive(url, saveTo, onProgress = () => {}, timeoutMs = 180_000) {
  const started = Date.now()
  const headers = { 'User-Agent': 'dsh-voice-standby', Accept: 'application/vnd.github.raw' }
  let total = 0
  let offset = 0
  let out = null
  try {
    fs.mkdirSync(path.dirname(saveTo), { recursive: true })
    out = fs.openSync(saveTo, 'w')
    onProgress(0, 0)

    while (true) {
      if (Date.now() - started > timeoutMs) {
        process.stdout.write('[dsh-voice-standby] 下载超时，放弃这个源\n')
        return null
      }
      // 先问总大小
      if (!total) {
        const head = await httpsGet(url, headers)
        head.stream.resume()
        const len = Number(head.headers['content-length'])
        if (head.status !== 200) {
          process.stdout.write(`[dsh-voice-standby] 下载失败：HTTP ${head.status}\n`)
          return null
        }
        total = len || 0
        onProgress(0, total)
        // 不支持 Range 就整块下
        if (!head.headers['content-range'] && head.headers['accept-ranges'] !== 'bytes') {
          const full = await httpsGet(url, headers)
          if (full.status !== 200) return null
          const chunks = []
          for await (const chunk of full.stream) chunks.push(chunk)
          const buffer = Buffer.concat(chunks)
          fs.writeSync(out, buffer, 0, buffer.length, 0)
          onProgress(buffer.length, buffer.length)
          return saveTo
        }
      }

      const chunkSize = 512 * 1024
      const end = Math.min(offset + chunkSize - 1, total - 1)
      let done = false
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          const response = await httpsGet(url, headers, offset, end)
          if (response.status !== 206 && response.status !== 200) {
            process.stdout.write(`[dsh-voice-standby] 分段请求返回 HTTP ${response.status}\n`)
            return null
          }
          for await (const chunk of response.stream) {
            fs.writeSync(out, chunk, 0, chunk.length, offset)
            offset += chunk.length
          }
          done = true
          onProgress(offset, total)
        } catch (error) {
          if (attempt === 3) {
            process.stdout.write(
              `[dsh-voice-standby] 分段失败（${offset}/${total}）：${error.message}\n`
            )
            return null
          }
          // 从断点重来 —— 已经下好的部分留着
          await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
        }
      }
      if (offset >= total) break
    }

    fs.closeSync(out)
    out = null
    const size = fs.statSync(saveTo).size
    // 太小肯定不对（压缩包至少 3MB）
    if (size < 1024 * 1024) {
      process.stdout.write(`[dsh-voice-standby] 下载的文件太小（${size} 字节），不对\n`)
      return null
    }
    process.stdout.write(
      `[dsh-voice-standby] 下载完成（${(size / 1024 / 1024).toFixed(1)} MB，用了 ${((Date.now() - started) / 1000).toFixed(0)} 秒）\n`
    )
    return saveTo
  } catch (error) {
    process.stdout.write(
      `[dsh-voice-standby] 下载出错：${error instanceof Error ? error.message : String(error)}\n`
    )
    return null
  } finally {
    if (out !== null) {
      try {
        fs.closeSync(out)
      } catch {
        /* 已经关了 */
      }
    }
  }
}

/**
 * 修复模型。
 *
 * 来源顺序（自动模式）：
 *   1. 本地压缩包 —— 有就解压，不联网
 *   2. git 仓库直连
 *   3. git 仓库国内镜像
 *
 * 压缩包一律**保留**。
 *
 * @param {string} sourceId - 'local' / 'direct' / 'mirror'，空 = 自动
 * @param {string} dataDir - 数据目录（压缩包下载到这儿）
 * @returns {Promise<{ ok: boolean, message: string, repaired: string[], source: string }>}
 */
export async function repairModel(sourceId, dataDir) {
  const target = modelDir()
  const all = sources()
  const wanted = sourceId ? all.filter((source) => source.id === sourceId) : all
  const attempts = []

  for (const source of wanted) {
    if (source.kind === 'local') {
      const local = findArchive(dataDir)
      if (!local) {
        attempts.push('本地压缩包：没找到')
        continue
      }
      writeProgress(dataDir, { source: 'local', label: source.label, status: 'extracting', downloaded: 0, total: 0 })
      const result = extractArchive(local, target)
      const state = checkModel()
      if (state.present) {
        writeProgress(dataDir, { source: 'local', label: source.label, status: 'done', downloaded: 0, total: 0 })
        return {
          ok: true,
          message: `模型已补全（用的本地压缩包：${path.basename(local)}，没联网）`,
          repaired: result.repaired,
          source: 'local'
        }
      }
      attempts.push(`本地压缩包：${result.message}`)
      continue
    }

    // 远程：直连或镜像
    if (!source.url) {
      attempts.push(`${source.label}：仓库地址没配好（package.json 里缺 repository 字段）`)
      continue
    }
    const saveTo = path.join(dataDir || os.tmpdir(), 'models', ARCHIVE_NAME)
    writeProgress(dataDir, {
      source: source.id,
      label: source.label,
      status: 'downloading',
      downloaded: 0,
      total: 0
    })
    const file = await downloadArchive(source.url, saveTo, (downloaded, total) => {
      writeProgress(dataDir, {
        source: source.id,
        label: source.label,
        status: 'downloading',
        downloaded,
        total
      })
    })
    if (!file) {
      attempts.push(`${source.label}：下载失败`)
      continue
    }
    writeProgress(dataDir, { source: source.id, label: source.label, status: 'extracting', downloaded: 0, total: 0 })
    const result = extractArchive(file, target)
    const state = checkModel()
    if (state.present) {
      writeProgress(dataDir, { source: source.id, label: source.label, status: 'done', downloaded: 0, total: 0 })
      return {
        ok: true,
        message: `模型已补全（来源：${source.label}）`,
        repaired: result.repaired,
        source: source.id
      }
    }
    attempts.push(`${source.label}：${result.message}`)
  }

  const state = checkModel()
  writeProgress(dataDir, { source: 'none', label: '', status: state.present ? 'done' : 'failed', downloaded: 0, total: 0 })
  return {
    ok: state.present,
    message: state.present
      ? '模型已完整'
      : `没能补全：${attempts.join('；')}`,
    repaired: [],
    source: 'none'
  }
}
