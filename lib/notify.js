/**
 * 跨进程通知：Windows 命名事件（Node 侧）。
 *
 * 和 Python 侧的 voice/notify.py 完全同构 —— 同一套事件名，
 * 两边都能收发：
 *   Python 发 → Node 收
 *   Node 发   → Python 收
 *
 * 事件名规则（notify.py 里也是这个）：
 *   Global\DSHVoice_<key>     （key 里的非法字符换成 _）
 *
 * 分工原则（跟 notify.py 的注释一样）：
 *   事件只负责「马上通知」，状态仍然写在文件里 ——
 *   文件负责「进程崩了也能查到最后状态」，查日志、查 bug 靠它。
 *   两者不是二选一。
 *
 * 为什么要 Node 侧也用事件：
 *   原来只有 Python↔Python 用事件，跨到 Node 就退回「轮询读文件」，
 *   同一套机制两种写法。koffi 让 Node 能直接调 Win32 的
 *   CreateEventW / SetEvent / WaitForSingleObject，两边就统一了。
 */
import koffi from 'koffi'
import { Worker } from 'node:worker_threads'

const kernel32 = koffi.load('kernel32.dll')

const CreateEventW = kernel32.func(
  'void* __stdcall CreateEventW(void* lpEventAttributes, int bManualReset, int bInitialState, const char16_t* lpName)'
)
const SetEvent = kernel32.func('int __stdcall SetEvent(void* hEvent)')
const WaitForSingleObject = kernel32.func('int __stdcall WaitForSingleObject(void* hObject, int dwMilliseconds)')
const ResetEvent = kernel32.func('int __stdcall ResetEvent(void* hEvent)')
const CloseHandle = kernel32.func('int __stdcall CloseHandle(void* hObject)')

/** WAIT_OBJECT_0 —— 等到了。 */
const WAIT_OBJECT_0 = 0
/** WAIT_TIMEOUT —— 超时了。 */
const WAIT_TIMEOUT = 0x102

/** 事件名里只允许这些字符（和 notify.py 的 _ALLOWED 一致）。 */
const ALLOWED = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.'.split('')
)

/**
 * 逻辑名 → Windows 事件名。
 * @param {string} key
 * @returns {string}
 */
export function eventName(key) {
  const safe = [...String(key)].map((ch) => (ALLOWED.has(ch) ? ch : '_')).join('')
  return `Global\\DSHVoice_${safe}`
}

/**
 * 发送方：fire() 让对方立刻知道。
 *
 * fire() 只发通知，**不负责状态** —— 状态还是写文件，
 * 对方收到通知后自己去读文件拿最新值。
 */
export class Notifier {
  /** @param {string} key */
  constructor(key) {
    this.key = key
    this.name = eventName(key)
    // 手动重置事件：fire 之后要等对方 reset 才能再触发
    this.handle = CreateEventW(null, 1, 0, this.name)
    this.ok = Boolean(this.handle)
  }

  /** 通知对方。 */
  fire() {
    if (!this.handle) return false
    return SetEvent(this.handle) !== 0
  }

  /** 释放句柄。 */
  close() {
    if (this.handle) {
      try {
        CloseHandle(this.handle)
      } catch {
        /* 忽略 */
      }
      this.handle = null
    }
  }
}

/**
 * 接收方。
 *
 * 注意：Node 主线程不能阻塞在 WaitForSingleObject 上（会卡死整个事件循环），
 * 所以「等」的动作放在 worker 线程里，主线程通过消息收结果。
 *
 * 短轮询版本 waitNowait() 不阻塞，可以直接在主线程用。
 */
export class Waiter {
  /** @param {string} key */
  constructor(key) {
    this.key = key
    this.name = eventName(key)
    this.handle = CreateEventW(null, 1, 0, this.name)
    this.ok = Boolean(this.handle)
  }

  /**
   * 看一眼有没有信号（不阻塞）。
   * @returns {boolean} 有信号返回 true（并自动 reset）
   */
  waitNowait() {
    if (!this.handle) return false
    const result = WaitForSingleObject(this.handle, 0)
    if (result === WAIT_OBJECT_0) {
      ResetEvent(this.handle)
      return true
    }
    return false
  }

  /** 清掉残留的信号。 */
  reset() {
    if (this.handle) ResetEvent(this.handle)
  }

  /** 释放句柄。 */
  close() {
    if (this.handle) {
      try {
        CloseHandle(this.handle)
      } catch {
        /* 忽略 */
      }
      this.handle = null
    }
  }
}

/**
 * 在后台线程里等事件 —— 不阻塞主线程。
 *
 * 主线程拿到的通知走 onHit 回调。
 * 这跟 notify.py 里的 Waiter.wait(timeout) 语义一样，
 * 只是 Node 那边不能阻塞等待。
 *
 * @param {string} key - 事件名
 * @param {(key: string) => void} onHit - 收到信号时调用
 * @returns {{ stop: () => void }}
 */
export function listenInBackground(key, onHit) {
  // 用独立 .cjs 文件起 worker（不是 eval）—— eval worker 的 require 从进程 cwd
  // 找模块，而 DSH 进程的 cwd 是它的安装目录，koffi 会找不到。
  const worker = new Worker(new URL('./notify-worker.cjs', import.meta.url), {
    workerData: { name: eventName(key) }
  })
  worker.on('message', (message) => {
    if (message && message.type === 'hit') onHit(key)
  })
  worker.on('error', (error) => {
    console.warn(`[dsh-voice-standby] 事件监听线程出错（${key}）：`, error)
  })
  return {
    stop() {
      worker.terminate()
    }
  }
}
