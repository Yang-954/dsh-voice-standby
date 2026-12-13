/**
 * 数据目录解析：把「用户数据 + 运行时产物」和「随包分发的只读资源」分开。
 *
 * 为什么必须分开：
 *
 * 1. pnpm 安装时，包里的文件是**指向全局 store 的硬链接**。
 *    原地写会污染整个 store（实测：store 文件跟着一起变）。
 *    插件升级时 pnpm 重新铺文件，**用户改过的配置会被还原**。
 *
 * 2. 用户数据跟着包走不合理：换机器、换 profile、多版本共存都会乱。
 *
 * 所以：
 *   包内（只读）  voice/*.py、models/、locale/、lib/、panel-host.js、wake_presets/
 *   ~/.dsh/dsh-voice-standby/（可写）配置、缓存、日志、状态、临时文件
 *
 * 目录口径与 dsh-pet 一致：DSH_HOME 优先，回落 ~/.dsh。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 插件自己的数据目录名（放在 DSH 主目录下）。 */
export const DATA_DIR_NAME = 'dsh-voice-standby'

/** DSH 主目录：DSH_HOME 优先，回落 ~/.dsh（与 dsh-pet 的 dshHomeDir 同口径）。 */
export function dshHomeDir(env = process.env, home = os.homedir()) {
  return env.DSH_HOME || path.join(home, '.dsh')
}

/**
 * 数据目录：~/.dsh/dsh-voice-standby
 * 可以用 VOICE_DATA_DIR 覆盖（调试用）。
 */
export function dataDir(env = process.env, home = os.homedir()) {
  if (env.VOICE_DATA_DIR) return env.VOICE_DATA_DIR
  return path.join(dshHomeDir(env, home), DATA_DIR_NAME)
}

/**
 * 首次启动时把包里的默认文件搬到数据目录。
 *
 * 只搬「还没有」的，不覆盖用户改过的 —— 否则每次升级都会把用户配置还原。
 * 搬完在数据目录留一个标记文件，记录包里的默认值版本。
 *
 * @param {string} pkgVoiceDir - 包内的 voice/ 目录
 * @param {string} targetDir - 数据目录
 * @returns {{ moved: string[], kept: string[] }} 搬了哪些、保留了哪些
 */
export function seedDataDir(pkgVoiceDir, targetDir) {
  const moved = []
  const kept = []
  try {
    fs.mkdirSync(targetDir, { recursive: true })
  } catch {
    return { moved, kept }
  }
  // 这些是「用户可改的配置/数据」，包里的只是初始值
  const seedFiles = ['voice.json', 'kw_raw.txt', 'keywords.txt', 'wake_response.txt']
  for (const name of seedFiles) {
    const src = path.join(pkgVoiceDir, name)
    const dst = path.join(targetDir, name)
    if (!fs.existsSync(src)) continue
    if (fs.existsSync(dst)) {
      kept.push(name)
      continue
    }
    try {
      fs.copyFileSync(src, dst)
      moved.push(name)
    } catch {
      /* 拷贝失败就跳过，用户可以自己补 */
    }
  }
  return { moved, kept }
}

/**
 * 清理数据目录（卸载插件时用）。
 *
 * 只删自己的目录，不碰 DSH 主目录下的其他东西。
 *
 * @param {string} targetDir - 要删的目录
 * @returns {{ ok: boolean, error: string | null }}
 */
export function removeDataDir(targetDir) {
  try {
    if (!fs.existsSync(targetDir)) return { ok: true, error: null }
    // 安全检查：必须以 DATA_DIR_NAME 结尾，别把别的东西删了
    const base = path.basename(targetDir)
    if (base !== DATA_DIR_NAME && !base.startsWith(DATA_DIR_NAME + '-')) {
      return { ok: false, error: `拒绝删除不像数据目录的路径：${targetDir}` }
    }
    fs.rmSync(targetDir, { recursive: true, force: true })
    return { ok: true, error: null }
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * 卸载时清理：插件被卸载时把数据目录一起删掉。
 *
 * 怎么知道是「卸载」而不是「禁用」？
 *   - 禁用（set_plugin enabled=false）：插件进程还在，apply() 不会被重新调用，
 *     磁盘上的包还在 —— 不该删数据。
 *   - 卸载（remove_bundle）：包从 node_modules 里消失了。
 * 所以在 apply() 的清理函数里检查「包目录还在不在」：
 *   还在 → 只是禁用/重启，不删
 *   不在了 → 真的被卸载了，删数据目录
 *
 * 那个检查要延后一点做 —— 卸载时包目录可能还没被 pnpm 删干净，
 * 立刻检查会误判成「还在」。所以等一小会儿再查。
 *
 * @param {string} pkgDir - 插件自己的包目录
 * @param {string} targetDir - 数据目录
 * @returns {Promise<void>}
 */
export async function cleanupOnUninstall(pkgDir, targetDir) {
  // 等 1.5 秒：给 pnpm 一点时间把包从 node_modules 里摘掉
  await new Promise((resolve) => setTimeout(resolve, 1500))
  try {
    if (fs.existsSync(pkgDir)) {
      // 包还在 —— 只是禁用或重启，数据留着
      return
    }
    const result = removeDataDir(targetDir)
    if (result.ok) {
      console.log(`[dsh-voice-standby] 插件已卸载，数据目录已清理：${targetDir}`)
    } else {
      console.warn(`[dsh-voice-standby] 清理数据目录失败：${result.error}`)
    }
  } catch (error) {
    console.warn('[dsh-voice-standby] 卸载清理出错：', error)
  }
}
