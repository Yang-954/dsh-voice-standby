/**
 * 事件监听线程。
 *
 * 为什么单独一个文件：
 *   Node 主线程不能阻塞在 WaitForSingleObject 上（会卡死整个事件循环），
 *   所以「等」的动作放在 worker 线程里。
 *
 *   用独立文件（而不是 eval）是因为 require 的解析基准：
 *   eval worker 的 require 从进程 cwd 找模块，而 DSH 进程的 cwd
 *   是它的安装目录，不是插件目录 —— koffi 就找不到了。
 *   独立文件有自己的路径，require 从它旁边找 node_modules，才对。
 */
const { parentPort, workerData } = require('node:worker_threads')
const koffi = require('koffi')

const kernel32 = koffi.load('kernel32.dll')
const CreateEventW = kernel32.func(
  'void* __stdcall CreateEventW(void*, int, int, const char16_t*)'
)
const WaitForSingleObject = kernel32.func('int __stdcall WaitForSingleObject(void*, int)')
const ResetEvent = kernel32.func('int __stdcall ResetEvent(void*)')

const handle = CreateEventW(null, 1, 0, workerData.name)
if (!handle) {
  parentPort.postMessage({ type: 'error', message: 'CreateEventW failed' })
} else {
  parentPort.postMessage({ type: 'ready' })
  for (;;) {
    // 阻塞等 —— 这个线程本来就是专门用来等的
    const result = WaitForSingleObject(handle, 1000)
    if (result === 0) {
      ResetEvent(handle)
      parentPort.postMessage({ type: 'hit' })
    }
  }
}
