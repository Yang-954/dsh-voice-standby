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
 * 现在是关的 —— 仓库还没上传，拉不到东西。
 * push 上去之后把它改成 true 就行，代码已经写好了。
 */
export const REMOTE_ENABLED = false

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
 * ⚠️ 远程两个（git 仓库直连 / 国内镜像）暂时**不启用** ——
 * 仓库还没上传，拉不到东西。等 push 上去之后把 REMOTE_ENABLED 打开。
 *
 * @type {{id: string, label: string, kind: string, url: string | null}[]}
 */
export function sources() {
  const info = repoInfo()
  const raw = info
    ? `https://raw.githubusercontent.com/${info.owner}/${info.repo}/${info.branch}/models/${ARCHIVE_NAME}`
    : null
  // 国内镜像：实测 raw.gitmirror.com / ghfast.top / raw.kgithub.com 都连不上，
  // 只有 gh-proxy.com 能用（HEAD 2.1s，能拉到 raw.githubusercontent 的内容）。
  const mirror = info
    ? `https://gh-proxy.com/https://raw.githubusercontent.com/${info.owner}/${info.repo}/${info.branch}/models/${ARCHIVE_NAME}`
    : null
  const list = [{ id: 'local', label: '本地压缩包', kind: 'local', url: null }]
  if (REMOTE_ENABLED) {
    list.push(
      { id: 'direct', label: 'git 仓库（直连）', kind: 'remote', url: raw },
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
 * 从 git 仓库拉压缩包。
 *
 * @param {string} url - raw 地址
 * @param {string} saveTo - 保存到哪（压缩包不删，下次还能用）
 * @returns {Promise<string | null>} 下载后的路径，失败返回 null
 */
export async function downloadArchive(url, saveTo) {
  try {
    process.stdout.write(`[dsh-voice-standby] 正在下载唤醒词模型压缩包…\n`)
    const response = await fetch(url, { redirect: 'follow' })
    if (!response.ok) {
      process.stdout.write(`[dsh-voice-standby] 下载失败：HTTP ${response.status}\n`)
      return null
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    // 太小肯定不对（压缩包至少 3MB）
    if (buffer.length < 1024 * 1024) {
      process.stdout.write(`[dsh-voice-standby] 下载的文件太小（${buffer.length} 字节），不对\n`)
      return null
    }
    fs.mkdirSync(path.dirname(saveTo), { recursive: true })
    fs.writeFileSync(saveTo, buffer)
    process.stdout.write(
      `[dsh-voice-standby] 下载完成（${(buffer.length / 1024 / 1024).toFixed(1)} MB）\n`
    )
    return saveTo
  } catch (error) {
    process.stdout.write(
      `[dsh-voice-standby] 下载出错：${error instanceof Error ? error.message : String(error)}\n`
    )
    return null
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
      const result = extractArchive(local, target)
      const state = checkModel()
      if (state.present) {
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
    const file = await downloadArchive(source.url, saveTo)
    if (!file) {
      attempts.push(`${source.label}：下载失败`)
      continue
    }
    const result = extractArchive(file, target)
    const state = checkModel()
    if (state.present) {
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
  return {
    ok: state.present,
    message: state.present
      ? '模型已完整'
      : `没能补全：${attempts.join('；')}`,
    repaired: [],
    source: 'none'
  }
}
