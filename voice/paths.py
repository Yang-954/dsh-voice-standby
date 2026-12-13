# -*- coding: utf-8 -*-
"""路径解析：把「只读的包内资源」和「可写的用户数据」分开。

为什么要分开：

1. pnpm 安装时，包里的文件是**指向全局 store 的硬链接**。
   原地写会污染整个 store；插件升级时 pnpm 重新铺文件，
   **用户改过的配置会被还原**。

2. 用户数据不该跟着包走 —— 换机器、换 profile、多版本共存都会乱。

所以：
  只读（包内）  voice/*.py、models/、locale/、wake_presets/
  可写（数据）  ~/.dsh/dsh-voice-standby/
      配置 voice.json / kw_raw.txt / keywords.txt
      缓存 cache/wake/、wake_presets/
      日志 *.log
      状态 *.flag 和状态 json
      临时 _speak_*.mp3

目录口径与 dsh-pet 一致：DSH_HOME 优先，回落 ~/.dsh。
环境变量 VOICE_DATA_DIR 可以覆盖（调试用），VOICE_PKG_DIR 指定包内目录。
"""
import os

# ---------------------------------------------------------------- 包内（只读）
# 脚本所在目录 = 包内 voice/
PKG_DIR = os.path.dirname(os.path.abspath(__file__))
# 包根（voice/ 的上一级）
PKG_ROOT = os.path.dirname(PKG_DIR)


def _pkg_dir():
    """包内 voice/ 目录 —— 只读，脚本和模型在这儿。"""
    return os.environ.get("VOICE_PKG_DIR") or PKG_DIR


# ---------------------------------------------------------------- 数据（可写）
def _dsh_home():
    """DSH 主目录：DSH_HOME 优先，回落 ~/.dsh。"""
    return os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")


def data_dir():
    """用户数据目录 —— 配置、日志、缓存、状态都写这儿。

    优先用 VOICE_DATA_DIR（Node 启动时传下来），否则按 DSH 惯例算。
    """
    override = os.environ.get("VOICE_DATA_DIR")
    if override:
        return override
    return os.path.join(_dsh_home(), "dsh-voice-standby")


DATA_DIR = data_dir()
PKG_VOICE = _pkg_dir()


def ensure_data_dir():
    """建好数据目录（带一个可写性探测）。

    建不出来就退回包内目录 —— 宁可写在包里，也不要整个插件起不来。
    """
    global DATA_DIR
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        probe = os.path.join(DATA_DIR, ".write-probe")
        with open(probe, "w", encoding="utf-8") as handle:
            handle.write("ok")
        os.remove(probe)
        return DATA_DIR
    except Exception:
        # 退回包内（link 安装时是真实文件，能写；npm 安装时是硬链接，会污染 store，
        # 但那是最后退路，总比插件起不来强）。
        DATA_DIR = PKG_VOICE
        return DATA_DIR


def path_in_data(*parts):
    """数据目录下的某个路径。"""
    return os.path.join(DATA_DIR, *parts)


def path_in_pkg(*parts):
    """包内资源的路径（只读）。"""
    return os.path.join(PKG_VOICE, *parts)


def write_atomic(path, content, encoding="utf-8"):
    """安全写文件：先写临时文件再改名。

    为什么不能直接写：
    包里的文件是硬链接到 pnpm store 的，直接写会污染整个 store。
    改名会断开链接 —— 新文件只属于这个目录，store 不受影响。
    """
    directory = os.path.dirname(os.path.abspath(path)) or "."
    try:
        os.makedirs(directory, exist_ok=True)
    except Exception:
        pass
    tmp = "%s.tmp-%d" % (path, os.getpid())
    try:
        with open(tmp, "w", encoding=encoding, newline="\n") as handle:
            handle.write(content)
        os.replace(tmp, path)
        return True
    except Exception:
        try:
            os.remove(tmp)
        except Exception:
            pass
        # 退一步：直接写。数据目录是我们自己的，不会有硬链接问题；
        # 只有退回包内目录时才有风险，但那时已经没别的办法了。
        try:
            with open(path, "w", encoding=encoding, newline="\n") as handle:
                handle.write(content)
            return True
        except Exception:
            return False
