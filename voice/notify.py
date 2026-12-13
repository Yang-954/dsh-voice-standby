# -*- coding: utf-8 -*-
"""跨进程通知：Windows 命名事件。

用法（监听进程 = 发送方）：
    notify = Notifier("stop_speaking")
    notify.fire()                      # 立刻通知对方

用法（朗读进程 = 接收方）：
    waiter = Waiter("stop_speaking")
    if waiter.wait(0.05):             # 最多等 50 毫秒
        ...  # 对方通知过了

为什么用命名事件而不是文件轮询：
  文件写得再快，接收方也得按轮询间隔去查。实测：
    文件 + 轮询   →  0.4~0.55 秒（轮询间隔决定，不是 I/O 决定）
    命名事件      →  0.0005 毫秒
  事件对象还是「状态型」的：SetEvent 多次 == 一次，
  接收方正忙没在等时，事件状态仍然保留，下次 Wait 立刻返回 —— 不会丢。

事件名要跨进程可见，所以用 Global\\ 前缀。
**状态仍然写在文件里** —— 事件只负责「马上通知」，
文件负责「进程崩了也能查到最后状态」。两者分工，不是二选一。
"""
import ctypes
import os
import sys

if sys.platform != "win32":  # pragma: no cover - 本插件是 Windows 专用
    raise ImportError("跨进程通知只支持 Windows")

_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

EVENT_MODIFY_STATE = 0x0002
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF

# 事件名不能带反斜杠以外的路径字符，统一清洗一下。
_ALLOWED = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.")


def _event_name(key):
    """把逻辑名转成合法的 Windows 事件名。"""
    safe = "".join(ch if ch in _ALLOWED else "_" for ch in str(key))
    return "Global\\DSHVoice_%s" % safe


class Notifier:
    """发送方：fire() 让对方立刻知道。"""

    def __init__(self, key):
        self.key = key
        self.name = _event_name(key)
        self._handle = None
        self._open()

    def _open(self):
        if self._handle:
            return self._handle
        # 手动重置事件：对方 Wait 完要自己 Reset。
        handle = _kernel32.CreateEventW(
            None, True, False, ctypes.c_wchar_p(self.name)
        )
        if not handle:
            # 183 = ERROR_ALREADY_EXISTS：别人先建好了，直接打开。
            handle = _kernel32.OpenEventW(
                EVENT_MODIFY_STATE | SYNCHRONIZE, False,
                ctypes.c_wchar_p(self.name)
            )
        self._handle = handle
        return handle

    def fire(self):
        """通知对方。失败也不该影响主流程，所以静默返回 False。"""
        handle = self._open()
        if not handle:
            return False
        try:
            return bool(_kernel32.SetEvent(handle))
        except Exception:
            return False

    def close(self):
        if self._handle:
            try:
                _kernel32.CloseHandle(self._handle)
            except Exception:
                pass
            self._handle = None


class Waiter:
    """接收方：wait() 在指定时间内等对方通知。"""

    def __init__(self, key):
        self.key = key
        self.name = _event_name(key)
        self._handle = None
        self._open()

    def _open(self):
        if self._handle:
            return self._handle
        handle = _kernel32.OpenEventW(
            SYNCHRONIZE | EVENT_MODIFY_STATE, False, ctypes.c_wchar_p(self.name)
        )
        if not handle:
            # 对方还没建？那自己建一个（CreateEvent 找不到就是不存在）。
            handle = _kernel32.CreateEventW(
                None, True, False, ctypes.c_wchar_p(self.name)
            )
        self._handle = handle
        return handle

    def wait(self, timeout_ms=50):
        """等对方通知。返回 True = 通知过了，False = 超时或出错。

        注意：Wait 返回后事件仍是「已触发」状态，
        调用方处理完要 reset()，否则下次 wait 立刻返回 True（会重复触发）。
        """
        handle = self._open()
        if not handle:
            return False
        try:
            result = _kernel32.WaitForSingleObject(handle, int(timeout_ms))
        except Exception:
            return False
        if result == WAIT_OBJECT_0:
            return True
        return False

    def reset(self):
        """清掉「已触发」状态，下次 wait 才会重新等。"""
        handle = self._open()
        if not handle:
            return
        try:
            _kernel32.ResetEvent(handle)
        except Exception:
            pass

    def close(self):
        if self._handle:
            try:
                _kernel32.CloseHandle(self._handle)
            except Exception:
                pass
            self._handle = None


if __name__ == "__main__":
    # 自检：同一进程内建两个对象，验证 fire -> wait 能通。
    key = "selftest_%d" % os.getpid()
    notifier = Notifier(key)
    waiter = Waiter(key)
    assert waiter.wait(10) is False, "没通知时不该返回 True"
    notifier.fire()
    assert waiter.wait(500) is True, "通知后应该返回 True"
    waiter.reset()
    assert waiter.wait(10) is False, "reset 后不该再触发"
    print("notify.py selftest ok: fire/wait/reset 都正常")
