# -*- coding: utf-8 -*-
"""语音助手 · 第 3 步：把 DSH 最新一条回答念出来。

声音：优先用微软「晓晓」在线语音（edge-tts，接近真人）；没网或失败时退回
      Windows 自带 SAPI（机械音，但一定能出声）。

文本来源：DSH 把每条消息写进本机会话文件
      ~/.dsh/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd
    本程序盯住「最近被修改的会话文件」，出现新的 assistant/message 就念。

用法：
    python voice_speak.py            # 一直盯着
    python voice_speak.py --once     # 只打印当前最新一条（测试）
    python voice_speak.py --list     # 列出看到的会话文件
    python voice_speak.py --say 文本 # 直接念一句（测试声音）
"""
import argparse
import asyncio
import ctypes
import glob
import io
import json
import os
import re
import sys
import threading
import time

import zstandard

SESSIONS_ROOT = os.path.join(os.path.expanduser("~"), ".dsh", "sessions")
HERE = os.path.dirname(os.path.abspath(__file__))

from paths import (  # noqa: E402  (必须在 HERE 之后导入)
    PKG_VOICE,
    ensure_data_dir,
    path_in_data,
    path_in_pkg,
)

# 数据目录（可写）：配置、日志、缓存、状态
DATA = ensure_data_dir()

LOG = path_in_data("speak.log")
TMP_MP3 = path_in_data("_speak_%d.mp3" % os.getpid())
SPEAK_FLAG = path_in_data("speaking.flag")
STOP_FLAG = path_in_data("stop_speaking.flag")
RESUME_FLAG = path_in_data("resume.flag")
REMAINDER = path_in_data("interrupted.json")
REQUEST_FILE = path_in_data("speak_request.json")
VOICE_TURN = path_in_data("voice_turn.json")
# 「用户正在说话」：监听那边写了这个文件，我们就不许出声。
USER_TALK_FLAG = path_in_data("user_talking.flag")
# 「用户在说话」标记的存活上限（秒）。
# 监听进程崩溃时来不及删标记，所以这个值到了就必须当它过期，
# 否则朗读会永远闭嘴，助手彻底哑掉。
USER_TALK_TTL = 30.0
# 「丢掉旧内容」：新一轮语音提问时写的，之前排队的直接作废。
DISCARD_FLAG = path_in_data("discard_queue.flag")
# 丢弃指令的存活上限（秒）—— 过期残留不该一直生效。
DISCARD_TTL = 60.0

VOICE = "zh-CN-XiaoxiaoNeural"   # 晓晓；换男声可用 zh-CN-YunxiNeural
RATE = "+10%"
LOG_MAX_BYTES = 5 * 1024 * 1024

# 念之前要改掉的名字：自己念出唤醒词，监听会当成你喊它，念到一半自己打断自己
def _wake_names():
    """从 kw_raw.txt 读唤醒词和别名，生成念稿里要替换的名字表。

    和 voice_listen.py 用同一份配置，换唤醒词时两边自动同步。
    别名全部来自配置文件，代码里不写死任何一个词。
    """
    try:
        with open(path_in_data("kw_raw.txt"), "r", encoding="utf-8") as handle:
            raw = handle.read().strip()
    except Exception:
        raw = ""
    names = []
    for part in raw.split():
        if part.startswith("@"):
            alias = part[1:].strip()
            if alias:
                names.append(alias)
        elif " " not in part and part:
            names.append(part)
    seen = set()
    ordered = []
    for item in names:
        if item and item not in seen:
            seen.add(item)
            ordered.append(item)
    return tuple(ordered)


WAKE_NAMES = _wake_names()
SPEECH_MAX = 600          # 一次最多念多少字（voice.json 里 max_chars 可改）
SPEECH_TAIL = "……后面还有，看屏幕吧。"

QUEUE = []
LOCK = threading.Lock()
STOP = threading.Event()


def log(msg):
    line = "%s %s" % (time.strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    try:
        # 超过 5MB 转一次，长期开着不会把日志写成几个 G
        if os.path.getsize(LOG) > LOG_MAX_BYTES:
            os.replace(LOG, LOG + ".1")
    except Exception:
        pass
    try:
        with io.open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def cleanup_temp():
    """上一次被强杀可能留下没删的临时音频。"""
    for pattern in ("_speak_*.mp3", "_speak_*.wav"):
        for path in glob.glob(path_in_data(pattern)):
            try:
                os.remove(path)
            except Exception:
                pass


# ---------------------------------------------------------------- 播放 / 合成
def touch_flag():
    """给监听那边打标记：我在放音，别把自己的声音当成唤醒词。"""
    try:
        with io.open(SPEAK_FLAG, "w", encoding="utf-8") as f:
            f.write(str(time.time()))
    except Exception:
        pass


# 跨进程通知：监听那边 fire，我们这边 wait。
# 事件是「状态型」的 —— 即使我们正忙没在等，下次 wait 也会立刻返回，不会丢。
try:
    from notify import Notifier, Waiter

    _stop_waiter = Waiter("stop_speaking")
    _talk_waiter = Waiter("user_talking")
    # 状态变化时通知 Host（界面那边）—— 状态本身仍然写进 agent_state.json，
    # 事件只负责「马上告诉它状态变了」，文件负责留痕（查日志、查 bug、崩了查最后状态）。
    _state_notifier = Notifier("voice_state")
except Exception:
    # 拿不到事件对象就退回纯文件轮询（慢一点，但能用）。
    class _NullWaiter:
        def wait(self, timeout_ms=50):
            return False

        def reset(self):
            pass

    class _NullNotifier:
        def fire(self):
            return False

    _stop_waiter = _NullWaiter()
    _talk_waiter = _NullWaiter()
    _state_notifier = _NullNotifier()


def play_mp3(path):
    touch_flag()
    try:
        return _play_mp3(path)
    finally:
        touch_flag()


def _play_mp3(path):
    """用 Windows 自带的 MCI 播 mp3，边放边看要不要被打断。

    返回：
      'ok'      放完了
      'stopped' 被打断（有人喊了唤醒词）
      'error'   打不开文件
    """
    winmm = ctypes.WinDLL("winmm")
    alias = "jv%d" % os.getpid()
    buf = ctypes.create_unicode_buffer(128)
    winmm.mciSendStringW("close %s" % alias, None, 0, None)
    device_type = "waveaudio" if str(path).lower().endswith(".wav") else "mpegvideo"
    rc = winmm.mciSendStringW(
        'open "%s" type %s alias %s' % (path, device_type, alias), buf, 128, None
    )
    if rc != 0:
        return "error"
    result = "ok"
    try:
        # 异步播放。停止信号靠命名事件等，不用 120ms 轮询 ——
        # 实测跨进程通知延迟 0.083ms，轮询要 120ms 才看得见。
        winmm.mciSendStringW("play %s" % alias, None, 0, None)
        mode = ctypes.create_unicode_buffer(32)
        while True:
            # 等最多 50 毫秒：有事立刻醒，没事就顺手刷新一下标志。
            if _stop_waiter.wait(50):
                _stop_waiter.reset()
                try:
                    os.remove(STOP_FLAG)
                except Exception:
                    pass
                winmm.mciSendStringW("stop %s" % alias, None, 0, None)
                result = "stopped"
                break
            touch_flag()  # 持续刷新"我在说话"的时间戳，监听那边才敢判断打断
            # 兜底：事件可能因为对方重启而失效，仍然看一眼文件。
            if os.path.exists(STOP_FLAG):
                try:
                    os.remove(STOP_FLAG)
                except Exception:
                    pass
                winmm.mciSendStringW("stop %s" % alias, None, 0, None)
                result = "stopped"
                break
            # 用户开口了 —— 立刻闭嘴，不等它念完这一句。
            if user_is_talking():
                winmm.mciSendStringW("stop %s" % alias, None, 0, None)
                result = "stopped"
                break
            mode.value = ""
            winmm.mciSendStringW("status %s mode" % alias, mode, 32, None)
            if mode.value.strip().lower() != "playing":
                break
    finally:
        winmm.mciSendStringW("close %s" % alias, None, 0, None)
    return result


# ---------------------------------------------------------------------------
# 念之前的文本过滤
#
# 之前是原样念的，结果一堆不该出声的东西全被念了出来：
#   - emoji 被念成「星星」「勾」「小鱼」（edge-tts 会自己给它配词）
#   - Markdown 符号被念成「井号」「星号」「反引号」
#   - 网址被念成一长串字母数字
#   - 表格念出来全是「竖线竖线竖线」
# 下面这套把它们清成能听的中文。
# ---------------------------------------------------------------------------

# emoji 和各类装饰符号。分段写是因为一个字符类塞不下全部范围。
EMOJI_RE = re.compile(
    "["
    "\U0001F1E0-\U0001F1FF"  # 区域指示符（国旗）
    "\U0001F300-\U0001F5FF"  # 常用 emoji（🐟✅🎉🔧…）
    "\U0001F600-\U0001F64F"  # 表情
    "\U0001F680-\U0001F6FF"  # 交通
    "\U0001F900-\U0001F9FF"  # 补充 emoji
    "\U0001FA00-\U0001FAFF"  # 补充 emoji 2
    "\U0001F000-\U0001F02F"  # 麻将
    "\U00002600-\U000026FF"  # ☀☁⚡ 等
    "\U00002700-\U000027BF"  # ✅❌✂ 等
    "\U00002B00-\U00002BFF"  # ⬛⬜ 等
    "\U000024C2-\U000024FF"  # ①②③ 带圈数字
    "\U00002500-\U000025FF"  # 几何图形
    "\U00002190-\U000021FF"  # 箭头（先换成中文再删）
    "\U0000203C-\U0000203D"  # ※‡
    "\U00003030\U0000303D"  # ゐ〽
    "\U000000A9\U000000AE\U00002122"  # ©®™
    "\U0000FE0F"  # 变体选择符（emoji 尾巴）
    "\U0000200D"  # 零宽连接符
    "]+"
)

# 箭头换成能念的中文，而不是直接删掉（箭头常带着因果关系）
ARROWS = {
    "→": "，也就是，",  "⇒": "，也就是，",  "->": "，也就是，",
    "←": "，反过来，",  "⇠": "，反过来，",
    "↑": "，往上，",    "↓": "，往下，",
    "⇢": "，然后，",    "⇥": "，接着，",
}

# 表格行（竖线开头结尾）
_TABLE_ROW = re.compile(r"^[ \t]*\|.*\|[ \t]*$", re.M)
# 表格分隔行（|---|---|
_TABLE_SEP = re.compile(r"^[ \t]*\|[\s:|-]+\|[ \t]*$", re.M)


def strip_markdown(text):
    """把 Markdown 收拾成能念的纯文本。

    顺序有讲究：先挖掉大的块（代码块、表格），再去行内的符号，
    最后清 emoji。反过来的话，代码块里的 emoji 会漏出去。

    返回清理后的文本；清空了返回空串（调用方负责兜底）。
    """
    s = str(text)

    # 0. 推理块：有些模型会把 <think> 直接吐在正文里，念出来就是一串乱码。
    #    有的带闭合标签，有的不带 —— 两种都要删掉内容，不然还是会念出来。
    s = re.sub(r"<think[\s\S]*?(?:</think>|$)", "", s, flags=re.I)
    s = re.sub(r"</?think[^>]*>", "", s, flags=re.I)

    # 1. 代码块：整块跳过。代码念出来是灾难，而且没人能靠听听懂。
    s = re.sub(r"```[\s\S]*?```", " ", s)
    s = re.sub(r"~~~[\s\S]*?~~~", " ", s)
    # 输出被截断时常见的「代码块没闭合」
    s = re.sub(r"```[\s\S]*$", " ", s)

    # 2. 表格：整行跳过。竖线念出来没法听。
    s = _TABLE_SEP.sub(" ", s)
    s = _TABLE_ROW.sub(" ", s)

    # 3. 图片：整个删掉（保留 alt 文字也没意义）
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", s)

    # 4. 链接：留文字，丢网址
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"\[([^\]]*)\]\[[^\]]*\]", r"\1", s)

    # 5. 裸网址：删。一长串字母数字听着像被念错了。
    s = re.sub(r"https?://\S+", " ", s)
    s = re.sub(r"www\.\S+", " ", s)

    # 6. 行内代码：留内容，去反引号
    s = re.sub(r"`([^`\n]+)`", r"\1", s)

    # 7. 标题井号
    s = re.sub(r"^[ \t]*#{1,6}[ \t]+", "", s, flags=re.M)

    # 8. 引用
    s = re.sub(r"^[ \t]*>[ \t]?", "", s, flags=re.M)

    # 9. 列表符号：先处理任务列表（- [x]），再处理普通列表
    s = re.sub(r"^[ \t]*[-*+][ \t]*\[[ xX]\][ \t]*", "", s, flags=re.M)
    s = re.sub(r"^[ \t]*[-*+][ \t]+", "", s, flags=re.M)
    s = re.sub(r"^[ \t]*\d+[.)][ \t]+", "", s, flags=re.M)

    # 10. 水平线
    s = re.sub(r"^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$", " ", s, flags=re.M)

    # 11. 强调：粗体、斜体、删除线
    s = re.sub(r"\*\*\*([\s\S]+?)\*\*\*", r"\1", s)
    s = re.sub(r"\*\*([\s\S]+?)\*\*", r"\1", s)
    s = re.sub(r"__([\s\S]+?)__", r"\1", s)
    s = re.sub(r"~~([\s\S]+?)~~", r"\1", s)
    s = re.sub(r"(?<![\w*])\*([^*\n]+)\*(?![\w*])", r"\1", s)

    # 12. HTML 标签
    s = re.sub(r"</?[a-zA-Z][^>]*>", " ", s)

    # 13. 箭头先换中文，再清 emoji（箭头段也在 EMOJI_RE 里）
    for a, b in ARROWS.items():
        s = s.replace(a, b)

    # 14. emoji
    s = EMOJI_RE.sub(" ", s)

    # 15. 剩下的漏网符号
    s = s.replace("|", "，")      # 表格竖线的漏网
    s = s.replace("`", "")       # 没配对的反引号
    s = s.replace("#", "")       # 残留井号
    s = s.replace("*", "")       # 没配对的星号
    s = s.replace("~", "")       # 残留波浪号

    # 16. 空白收拾：多余空行收成一行，空行里的空白清掉
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"[ \t]*\n[ \t]*", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)

    # 17. 删掉网址/代码块留下的悬空格：
    #     「打开  就能看了」两个空格念出来会顿一下，收成一个。
    #     句末的悬空格直接去掉。
    s = re.sub(r"[ \t]+([，。！？；、,.!?;])", r"\1", s)
    s = re.sub(r"[ \t]+$", "", s, flags=re.M)

    return s.strip()


def strip_decorations(text):
    """兜底版本：只清 emoji 和符号，别的都留着。

    整段回答如果被 strip_markdown 清空了（回答本身就是一张表或一段代码），
    就用这个版本重来一遍，好歹还能念点东西。
    """
    s = EMOJI_RE.sub(" ", str(text))
    s = s.replace("|", "，")   # 竖线念出来是「竖线竖线竖线」，换成逗号
    s = s.replace("`", "")
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def _check_emoji_pattern():
    """emoji 字符类里绝不能混进 ASCII 的数字和字母。

    这里踩过坑：Python 的 "\\u" 转义只吃 4 位十六进制，写成 "\\u00002122"
    会被解析成 U+0000 加上字面字符 "2122" —— 于是 ASCII 的 1、2、3 全进了
    字符类，「13 度」里的 1 和 3 被当 emoji 删掉了。

    所以：字符类里出现任何 ASCII 可打印字符都是 bug，宁可报错。
    """
    bad = sorted(set(c for c in EMOJI_RE.pattern if 0x20 <= ord(c) < 0x7F
                      and c not in "\\^]-[]+"))
    assert not bad, "emoji 字符类混进了 ASCII：" + repr("".join(bad))
    return True


def split_sentences(text, limit=90, min_chars=24):
    """按句号切开，但把太短的碎片并入下一句。

    太短的片段（比如“好。”“第一，”）单独去请求在线合成很容易失败，
    合并成 24 字以上能明显减少“没有收到音频”的概率。
    """
    parts = re.split(r"(?<=[。！？!?;；\n])", text)
    merged = []
    for p in parts:
        if not p.strip():
            continue
        if merged and len(merged[-1]) < min_chars:
            merged[-1] += p
        else:
            merged.append(p)
    out, cur = [], ""
    for p in merged:
        if len(cur) + len(p) <= limit:
            cur += p
        else:
            if cur:
                out.append(cur)
            cur = p
    if cur:
        out.append(cur)
    return out or [text]


VOICE_CFG = path_in_data("voice.json")


def current_voice():
    """读音配置放在 voice.json，改了立刻生效，不用重启。"""
    voice, rate = VOICE, RATE
    try:
        with io.open(VOICE_CFG, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if isinstance(cfg.get("voice"), str) and cfg["voice"]:
            voice = cfg["voice"]
        if isinstance(cfg.get("rate"), str) and cfg["rate"]:
            rate = cfg["rate"]
    except Exception:
        pass
    return voice, rate


def speech_limit():
    """voice.json 里的 max_chars 优先，没写就用 SPEECH_MAX。"""
    try:
        with io.open(VOICE_CFG, "r", encoding="utf-8") as f:
            value = int(json.load(f).get("max_chars") or 0)
        return value if value > 40 else SPEECH_MAX
    except Exception:
        return SPEECH_MAX


def for_speech(text):
    """念之前收拾文本：

    - 自己的名字一律不念（换成「语音助手」），免得被自己的回声唤醒；
    - Markdown、emoji、网址这些念不出口的东西先清掉；
    - 太长的回答只念开头，剩下的让人看屏幕。
    """
    s = str(text)
    for name in WAKE_NAMES:
        s = s.replace(name, "语音助手")
    # 清完可能什么都不剩（回答本身就是一张表或一段代码），那就退回保守版
    cleaned = strip_markdown(s)
    s = cleaned if cleaned.strip() else strip_decorations(s)
    if not s.strip():
        return ""
    limit = speech_limit()
    if len(s) <= limit:
        return s
    cut = s[:limit]
    stop = max(cut.rfind("。"), cut.rfind("！"), cut.rfind("？"))
    if stop >= limit * 0.5:
        cut = cut[:stop + 1]
    return cut + SPEECH_TAIL


PROXY_KEYS = (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "all_proxy",
)


def synth_edge(text, path):
    """把一句话合成成 mp3 文件（在线语音）。

    微软语音服务国内可直连，绕代理反而慢，所以这一段临时把代理变量摘掉。
    """
    import edge_tts

    voice, rate = current_voice()

    async def run():
        communicate = edge_tts.Communicate(text, voice, rate=rate)
        await communicate.save(path)

    saved = {key: os.environ.get(key) for key in PROXY_KEYS}
    for key in PROXY_KEYS:
        os.environ.pop(key, None)
    old_no_proxy = os.environ.get("NO_PROXY")
    os.environ["NO_PROXY"] = "*"
    try:
        asyncio.run(run())
    finally:
        os.environ.pop("NO_PROXY", None)
        if old_no_proxy is not None:
            os.environ["NO_PROXY"] = old_no_proxy
        for key, value in saved.items():
            if value is not None:
                os.environ[key] = value


def speak_edge(text):
    synth_edge(text, TMP_MP3)
    return play_mp3(TMP_MP3)


# ---- 本地兜底：Kokoro（离线神经语音，音色名和在线那套一致）----
KOKORO_DIR = os.path.join(PKG_VOICE, "models", "kokoro-int8-multi-lang-v1_1")

# 在线音色名 -> Kokoro 说话人 ID
KOKORO_SID = {
    "zh-CN-XiaoxiaoNeural": 47, "zh-CN-XiaoyiNeural": 48,
    "zh-CN-YunjianNeural": 49, "zh-CN-YunxiNeural": 50,
    "zh-CN-YunxiaNeural": 51, "zh-CN-YunyangNeural": 52,
}
_KOKORO = {}


def kokoro_instance():
    if _KOKORO.get("tts") is not None:
        return _KOKORO["tts"]
    import sherpa_onnx

    if not os.path.isdir(KOKORO_DIR):
        raise RuntimeError("本地语音模型不存在: " + KOKORO_DIR)
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=os.path.join(KOKORO_DIR, "model.int8.onnx"),
                voices=os.path.join(KOKORO_DIR, "voices.bin"),
                tokens=os.path.join(KOKORO_DIR, "tokens.txt"),
                data_dir=os.path.join(KOKORO_DIR, "espeak-ng-data"),
                dict_dir=os.path.join(KOKORO_DIR, "dict"),
                lexicon=",".join(
                    [
                        os.path.join(KOKORO_DIR, "lexicon-us-en.txt"),
                        os.path.join(KOKORO_DIR, "lexicon-zh.txt"),
                    ]
                ),
            ),
            num_threads=4,
            provider="cpu",
        ),
        max_num_sentences=1,
    )
    _KOKORO["tts"] = sherpa_onnx.OfflineTts(cfg)
    return _KOKORO["tts"]


def synth_kokoro(text, path):
    """本地合成到 wav，离线可用（比在线慢，但不会哑）。"""
    import numpy as np
    import wave as wave_mod

    voice, _ = current_voice()
    sid = KOKORO_SID.get(voice, 50)
    tts = kokoro_instance()
    audio = tts.generate(text, sid=sid, speed=1.0)
    samples = np.asarray(audio.samples, dtype=np.float32)
    with wave_mod.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(audio.sample_rate)
        w.writeframes((samples * 32767).astype(np.int16).tobytes())
    return path


def speak_sapi(text, cache={}):
    engine = cache.get("engine")
    if engine is None:
        import pyttsx3
        engine = pyttsx3.init()
        for v in engine.getProperty("voices"):
            if "zh" in (v.id or "").lower():
                engine.setProperty("voice", v.id)
                break
        engine.setProperty("rate", 185)
        cache["engine"] = engine
    engine.say(text)
    engine.runAndWait()


def speak(text):
    """念一段话。同一时刻只允许一个在念。

    之前的版本没有这把锁：看门狗重启线程的窗口里，
    两个 worker 会同时从队列里取活，两段语音就叠着播了。
    """
    if not SPEAK_LOCK.acquire(False):
        log("还有一段在念，这条先跳过")
        return
    try:
        _speak(text)
    finally:
        SPEAK_LOCK.release()


def _speak(text):
    """边播边提前合成下一句，句与句之间不再等网络。

    生产者线程：按顺序把每句合成成 mp3，最多提前备 3 句。
    消费者（本线程）：一句一句播；被打断就丢掉后面的，把没念的存起来。
    """
    # 开播前把残留的停止信号清干净。
    #
    # 文件和事件都要清：空闲时对方可能发过停止信号（比如它刚好在别处被打断），
    # 那个信号会一直「已触发」着 —— 不清的话这一段一开播就立刻被停掉。
    try:
        os.remove(STOP_FLAG)
    except Exception:
        pass
    _stop_waiter.reset()

    sentences = [
        s for s in split_sentences(for_speech(text)) if re.sub(r"[^\w\u4e00-\u9fff]", "", s)
    ]
    if not sentences:
        return

    import queue as _queue

    buf = _queue.Queue(maxsize=3)
    abort = {"v": False}
    cache = {}

    def producer():
        try:
            for i, sentence in enumerate(sentences):
                if abort["v"]:
                    break
                # 用户开口了 → 别再合成了，白费网络和时间。
                if user_is_talking():
                    log("用户开口了，放弃后面的合成")
                    abort["v"] = True
                    break
                mp3 = path_in_data("_speak_%d_%d.mp3" % (os.getpid(), i))
                wav = path_in_data("_speak_%d_%d.wav" % (os.getpid(), i))
                # 先试在线（最自然），失败 3 次（隔 0.4/1.0/2.0 秒）再退本地
                ok = False
                for delay in (0.4, 1.0, 2.0):
                    try:
                        synth_edge(sentence, mp3)
                        ok = True
                        break
                    except Exception as exc:
                        cache["error"] = exc
                        time.sleep(delay)
                if ok:
                    buf.put((i, mp3))
                    continue
                # 在线失败：默认立刻用系统语音顶上（快，机械但不会让人干等）。
                # 想要本地神经语音（更自然但慢 20～40 秒）可设环境变量 VOICE_TTS=kokoro。
                if os.environ.get("VOICE_TTS", "").lower() == "kokoro":
                    try:
                        log("在线合成失败，改用本地神经语音（%s）" % sentence[:16])
                        synth_kokoro(sentence, wav)
                        buf.put((i, wav))
                        continue
                    except Exception as exc:
                        cache["error"] = exc
                log("在线合成失败，这句改用系统语音（%s）" % sentence[:16])
                buf.put((i, None))
        finally:
            buf.put(None)  # 收尾标记：念完就退出，别让消费端一直等

    threading.Thread(target=producer, daemon=True).start()

    # 整段朗读期间一直刷新 speaking.flag：句与句之间在等在线合成时，
    # 监听那边也不会误以为「念完了」（否则会提前开免唤醒窗口，把自己的声音当你说话）
    stop_beat = threading.Event()

    def beat():
        while not stop_beat.is_set():
            touch_flag()
            # 这里必须同时喂看门狗：念一段长内容可能超过 30 秒，
            # 而 BEAT 只在 worker 循环开头更新的话，看门狗会误判「卡死」
            # 然后再起一个 worker —— 两个 worker 一起从队列取活，两段声音就叠上了。
            BEAT["t"] = time.time()
            stop_beat.wait(0.5)

    threading.Thread(target=beat, daemon=True).start()
    try:
        while True:
            item = buf.get()
            if item is None:
                return
            index, path = item
            # 用户开口了 → 立刻停，不要把这一句播出去。
            if user_is_talking():
                abort["v"] = True
                log("用户开口了，停止朗读")
                return
            # 手动停止（面板上的「停止朗读」按钮）→ 这一句别播了。
            # 为什么要在播放前也查一遍：
            #   在线合成要 2~3 秒，这段时间还没开始播，
            #   用户在这时候点「停止朗读」，play_mp3 里那层检查根本看不到信号，
            #   合成完了照样念出来 —— 那就白停了。
            if _stop_waiter.wait(0):
                _stop_waiter.reset()
                try:
                    os.remove(STOP_FLAG)
                except Exception:
                    pass
                abort["v"] = True
                log("收到停止信号，不播了")
                return
            if os.path.exists(STOP_FLAG):
                try:
                    os.remove(STOP_FLAG)
                except Exception:
                    pass
                abort["v"] = True
                log("收到停止信号，不播了")
                return
            result = "error"
            if path is not None and os.path.exists(path):
                result = play_mp3(path)
                try:
                    os.remove(path)
                except Exception:
                    pass
            if result == "stopped":
                abort["v"] = True
                remainder = sentences[index:]
                save_remainder(remainder)
                log("被打断，停止朗读（还剩 %d 句，已存起来）" % len(remainder))
                return
            if result == "ok":
                continue
            if cache.get("error") is not None:
                log("在线语音重试后仍失败（改用系统语音）: %s" % cache.get("error"))
            try:
                speak_sapi(sentences[index])
            except Exception as exc:
                log("系统语音也失败: %s" % exc)
                return
    finally:
        stop_beat.set()


# ---------------------------------------------------------------- 读取会话
def newest_session_file():
    pattern = os.path.join(SESSIONS_ROOT, "**", "session-*", "session.v4.jsonl.zstd")
    files = [f for f in glob.glob(pattern, recursive=True) if os.path.getsize(f) > 0]
    if not files:
        return None
    return max(files, key=os.path.getmtime)


def stat_sig(path):
    """(大小, 修改时间)：没变就不用把整个会话重新解压一遍。"""
    try:
        st = os.stat(path)
        return (st.st_size, st.st_mtime_ns)
    except Exception:
        return None


def read_records(path):
    out = []
    try:
        with open(path, "rb") as fh:
            reader = zstandard.ZstdDecompressor().stream_reader(fh)
            text = io.TextIOWrapper(reader, encoding="utf-8")
            for line in text:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except Exception:
                    continue
    except Exception as exc:
        log("读取会话失败: %s" % exc)
    return out


def assistant_texts(records):
    items = []
    for rec in records:
        if rec.get("type") != "assistant/message":
            continue
        seq = rec.get("seq")
        msg = (rec.get("data") or {}).get("message") or {}
        if msg.get("role") != "assistant":
            continue
        chunks = []
        for part in msg.get("content") or []:
            if isinstance(part, dict) and part.get("type") == "text":
                t = part.get("text") or ""
                if t.strip():
                    chunks.append(t)
        cleaned = strip_markdown(" ".join(chunks))
        if cleaned:
            items.append((seq, cleaned))
    return items


def turn_of(rec):
    """这条记录属于第几轮（assistant/message 的 data.turn）。"""
    data = rec.get("data") or {}
    value = data.get("turn")
    return value if isinstance(value, int) else None


def spoken_text(rec):
    """一条 assistant/message 记录里要念的文本（去掉 markdown）。"""
    msg = (rec.get("data") or {}).get("message") or {}
    if msg.get("role") != "assistant":
        return ""
    chunks = []
    for part in msg.get("content") or []:
        if isinstance(part, dict) and part.get("type") == "text":
            t = part.get("text") or ""
            if t.strip():
                chunks.append(t)
    return strip_markdown(" ".join(chunks))


# ---------------------------------------------------------------- 被打断的剩余句子
def save_remainder(sentences):
    """被打断时把还没念的句子存起来，等你说「继续」接着念。"""
    try:
        payload = {"sentences": sentences, "at": time.time()}
        with io.open(REMAINDER, "w", encoding="utf-8") as f:
            f.write(json.dumps(payload, ensure_ascii=False))
    except Exception as exc:
        log("保存剩余句子失败: %s" % exc)


def take_remainder():
    """读取剩余句子并清掉，返回句子列表（没有就返回空）。"""
    try:
        with io.open(REMAINDER, "r", encoding="utf-8") as f:
            payload = json.load(f)
        os.remove(REMAINDER)
        sentences = payload.get("sentences") or []
        return [s for s in sentences if isinstance(s, str) and s.strip()]
    except Exception:
        return []


def read_voice_turn():
    """读 voice_turn.json，**不删**。返回 (at, 距今秒数)。

    这个文件表示「这一轮是语音问的」。
    之前是一读到就删，结果模型刚开始响应（turn/start）标记就没了，
    界面从「思考中」变回「已就绪」—— 可那会儿模型正在生成呢。
    现在改成保留到这轮念完（turn/end）才删：
    等模型、生成中、朗读中，界面一路都是「思考中 / 正在念」。
    """
    try:
        import json as _json

        with io.open(VOICE_TURN, "r", encoding="utf-8") as f:
            at = _json.load(f).get("at") or 0
        age = (time.time() * 1000 - float(at)) / 1000.0
        return at, age
    except Exception:
        return 0, 1e9


def clear_voice_turn():
    """这轮结束了（或标记过期），把标记删掉。"""
    try:
        os.remove(VOICE_TURN)
    except Exception:
        pass


def agent_state():
    """智能体当前到底忙不忙 —— 依据会话文件里的轮次，不是时间戳猜测。

    最新 turn/start 的轮号 > 最新 turn/end 的轮号 → 这一轮还在进行（thinking）。
    这就是界面那个状态点该显示的东西：
      - 用户发完消息、智能体在干活 → 思考中
      - 正在朗读 → 正在念（speaking 优先）
      - 一条念完、下一条还没来，但智能体还在跑 → 还是思考中
      - 这一轮真的结束了 → 已就绪
    """
    start = LATEST_TURN_START[0]
    end = LAST_TURN_END[0]
    if start is None:
        return "idle"
    if end is None or start > end:
        return "thinking"
    return "idle"


def write_agent_state():
    """把智能体的真实状态写出来，界面据此显示状态点。

    双写：
      文件 agent_state.json —— 留痕。查日志、查 bug、进程崩了之后查最后状态都靠它。
      事件 voice_state       —— 通知。Host 那边不用再轮询文件，收到就知道该看一眼了。
    """
    payload = {
        "state": agent_state(),
        "at": int(time.time() * 1000),
        "turn": LATEST_TURN_START[0],
    }
    try:
        with io.open(AGENT_STATE_FILE, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(payload))
    except Exception:
        pass
    try:
        _state_notifier.fire()
    except Exception:
        pass


def take_resume():
    """监听那边说了「继续」会写这个标记。"""
    try:
        age = time.time() - os.path.getmtime(RESUME_FLAG)
        if age > 120:
            os.remove(RESUME_FLAG)
            return False
        os.remove(RESUME_FLAG)
        return True
    except Exception:
        return False


def take_request():
    """外部（比如我调试时）可以把要念的文字写进 speak_request.json，由本进程统一朗读，
    避免再起第二个播放进程抢音频设备。"""
    try:
        with io.open(REQUEST_FILE, "r", encoding="utf-8") as f:
            text = json.load(f).get("text") or ""
        os.remove(REQUEST_FILE)
        return text if isinstance(text, str) else ""
    except Exception:
        return ""


BEAT = {"t": time.time()}

# 当前这一轮的轮号，和「这一轮是不是语音问的」。
# voice_turn.json 是一次性标记（读完就删），所以要靠轮号把一整轮串起来，
# 否则一轮里只会念第一条 assistant 消息，后面中间返回和最终答案都不念。
CUR_TURN = None
VOICE_TURN_NO = None

# 最近一次看到的「轮已结束」标记（turn/end 里的 turn 号）。
# turn/end 是模型生成完就写进文件的，那会儿朗读才刚开始 —— 所以不能拿它当
# 「念完了」的信号。要靠它 + 队列排空，才知道这轮真的念完了。
LAST_TURN_END = [None]

# 最近一次看到的「轮已开始」（turn/start 里的 turn 号）。
# 配合 LAST_TURN_END 就能判断智能体当前到底忙不忙：
#   最新 turn/start > 最新 turn/end  →  这一轮还在进行 → thinking
LATEST_TURN_START = [None]

# 智能体状态文件：界面（Node 侧）读它来决定显示「思考中」还是「已就绪」。
AGENT_STATE_FILE = path_in_data("agent_state.json")

# 朗读线程的代次号：看门狗要重启线程时 +1，
# 老线程发现自己不是最新那代就退出 —— 否则两个线程会同时从队列取活，
# 两段语音叠在一起念。
WORKER_GEN = [0]


def user_is_talking():
    """用户正在说话吗？监听那边说话期间会写这个标记。

    标记存在 = 用户开口了 = 我们不许出声。

    必须带过期判断，不能只看文件在不在：
    监听进程要是崩了，标记会留在盘上（没机会删），
    那时我们就永远不出声了 —— 整个助手哑掉。
    超过 USER_TALK_TTL 秒就当它过期。
    """
    try:
        age = time.time() - os.path.getmtime(USER_TALK_FLAG)
    except Exception:
        return False
    return age < USER_TALK_TTL


def take_discard():
    """取出「丢掉旧内容」的指令（如果有）。

    用户提了新问题，之前排队的那些回答就不该再念了 —— 他要听的是新答案。

    同样要带过期判断：监听崩溃残留的标记不该一直生效，
    否则会莫名其妙把队列清空。
    """
    try:
        age = time.time() - os.path.getmtime(DISCARD_FLAG)
    except Exception:
        return False
    if age >= DISCARD_TTL:
        try:
            os.remove(DISCARD_FLAG)
        except Exception:
            pass
        return False
    try:
        os.remove(DISCARD_FLAG)
    except Exception:
        pass
    return True

# 同一时刻只允许一个线程在放音
SPEAK_LOCK = threading.Lock()

# 现在还有没有活要念。队列非空时为 True ——
# 界面那个「正在念」的状态点只看 speaking.flag 的时间戳（2 秒窗口），
# 两条消息之间要等合成（2~3 秒），不持续刷新的话状态会掉成「思考中」。
SPEAKING_ACTIVE = [False]


def worker():
    gen = WORKER_GEN[0]

    # 只要队列里还有活，就一直刷新 speaking.flag。
    # 界面判定「正在念」只看 speaking.flag 的时间戳（2 秒窗口），
    # 而两条消息之间要等在线合成下一句（2~3 秒），间隙里标志会过期，
    # 状态就掉到「思考中」—— 队列一长就必然发生。
    stop_beat = threading.Event()

    def beat():
        while not stop_beat.is_set():
            if SPEAKING_ACTIVE[0]:
                touch_flag()
                BEAT["t"] = time.time()
            stop_beat.wait(0.5)

    threading.Thread(target=beat, daemon=True).start()
    try:
        while not STOP.is_set():
            # 已经被更新的线程取代了 —— 老线程老实退出，别跟人抢音频设备
            if gen != WORKER_GEN[0]:
                return
            BEAT["t"] = time.time()
            # 用户提了新问题 → 之前排队的旧内容作废（他说完了，之前的就不念了）
            if take_discard():
                with LOCK:
                    dropped = len(QUEUE)
                    QUEUE.clear()
                try:
                    os.remove(REMAINDER)
                except Exception:
                    pass
                if dropped:
                    log("用户提了新问题，丢掉之前排队的 %d 条" % dropped)
            # 用户正在说话 → 不许出声。等他说完。
            # 事件通知能立刻发现「用户刚开口」，不用等 200ms 的轮询周期。
            if _talk_waiter.wait(0):
                _talk_waiter.reset()
            if user_is_talking():
                SPEAKING_ACTIVE[0] = False
                time.sleep(0.05)
                continue
            extra = take_request()
            if extra:
                SPEAKING_ACTIVE[0] = True
                log("念（外部请求）：%s" % extra[:40])
                speak(extra)
                continue
            if take_resume():
                try:
                    age = time.time() - os.path.getmtime(RESUME_FLAG + ".stamp")
                except Exception:
                    age = -1
                rest = take_remainder()
                SPEAKING_ACTIVE[0] = True
                if rest:
                    log("继续念剩下的 %d 句（从收到指令到我开工 %.1fs）" % (len(rest), age))
                    speak(" ".join(rest))
                else:
                    log("收到「继续」，但没有存下的内容")
                    speak("刚才那段已经念完了。")
                continue
            with LOCK:
                job = QUEUE.pop(0) if QUEUE else None
            if job is None:
                SPEAKING_ACTIVE[0] = False
                # 队列空着就等事件，别空转 200ms 一趟。
                # 新内容进来时监听那边会 fire 对应的事件。
                if _stop_waiter.wait(0.05):
                    # 空闲时收到停止信号 —— 多半是用户在面板上点了「停止朗读」，
                    # 而这会儿没什么可停的。把残留的标记清掉，
                    # 别让它留到下一段开播时误伤（虽然开播前也会清，但别留垃圾）。
                    try:
                        os.remove(STOP_FLAG)
                    except Exception:
                        pass
                _stop_waiter.reset()
                _talk_waiter.wait(0.05)
                _talk_waiter.reset()
                continue
            SPEAKING_ACTIVE[0] = True
            log("念：%s" % job[:40])
            speak(job)
    finally:
        SPEAKING_ACTIVE[0] = False
        stop_beat.set()


def run_selftest():
    """不联网、不出声，只检查念之前的文本处理对不对。"""
    short = "明天成都 13 到 19 度，阴。"
    assert for_speech(short) == short, "短句不该被改"
    spoken = for_speech("想唤醒我，说「%s」或者「%s」都行。" % (_wake_names()[0], _wake_names()[0]))
    for name in _wake_names():
        assert name not in spoken, "自己的名字不能念：" + spoken
    # 造一段比朗读上限长的文本（上限由 voice.json 的 max_chars 决定，可能是 200~600）
    long_text = "这是第一句。" * (speech_limit() // 5 + 20)
    cut = for_speech(long_text)
    assert cut.endswith(SPEECH_TAIL), "长回答要提示看屏幕"
    assert len(cut) <= speech_limit() + len(SPEECH_TAIL), "长回答要截短"

    # ---- 过滤层 ----
    # emoji 字符类里不能混进 ASCII 数字（踩过的坑）
    _check_emoji_pattern()

    # 数字和单位不能被误删
    num = "明天成都 13 到 19 度，阴。"
    assert for_speech(num) == num, "数字被误删：" + repr(for_speech(num))

    # emoji 不该出现
    emoji = "老板你好 🐟✅🎉"
    out = for_speech(emoji)
    assert "🐟" not in out and "✅" not in out, "emoji 没清掉：" + out
    assert "老板你好" in out, "emoji 清多了：" + out

    # Markdown 符号不该被念出来
    md = "这是**重点**，还有 `代码` 和 [链接](http://a.com)"
    out = for_speech(md)
    assert "**" not in out, "粗体符号没清掉：" + out
    assert "`" not in out, "反引号没清掉：" + out
    assert "http" not in out, "网址没清掉：" + out
    assert "重点" in out and "代码" in out and "链接" in out, "内容被误删：" + out

    # 代码块整块跳过
    code = "前面这句要念。\n```python\nprint('不要念')\n```\n后面这句也要念。"
    out = for_speech(code)
    assert "不要念" not in out, "代码块没跳过：" + out
    assert "前面这句要念" in out and "后面这句也要念" in out, "代码块误删：" + out

    # 表格整行跳过
    table = "看这个表：\n| 名字 | 值 |\n| --- | --- |\n| a | 1 |\n结束。"
    out = for_speech(table)
    assert "|" not in out, "表格竖线没清掉：" + out
    assert "看这个表" in out and "结束" in out, "表格误删：" + out

    # 箭头换成中文而不是删掉
    out = for_speech("A → B")
    assert "→" not in out, "箭头没换掉：" + out
    assert "也就是" in out, "箭头没换成中文：" + out

    # 全是表格的回答不能清成空
    only_table = "| a | b |\n| --- | --- |\n| c | d |"
    out = for_speech(only_table)
    assert out.strip(), "整段清空了应该有兜底"
    assert "|" not in out, "兜底版本竖线没清掉：" + out

    print("selftest ok: 短句原样 / 名字已换 / 长句 %d→%d 字 / 过滤层已过" % (len(long_text), len(cut)))
    return 0


def main():
    global CUR_TURN, VOICE_TURN_NO
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="只打印最新一条回答，不出声")
    ap.add_argument("--say", help="直接念一句话")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--selftest", action="store_true", help="只自检文本处理，不出声")
    ap.add_argument("--interval", type=float, default=1.5)
    args = ap.parse_args()

    if args.selftest:
        return run_selftest()

    if args.say:
        speak(args.say)
        return 0

    if args.list:
        print("最新会话文件:", newest_session_file())
        return 0

    path = newest_session_file()
    if not path:
        log("没找到会话文件，退出")
        return 1

    items = assistant_texts(read_records(path))
    last_seq = max([s for s, _ in items], default=0)

    if args.once:
        if items:
            print(items[-1][1][:800])
        return 0

    cleanup_temp()
    # 清掉上一次崩溃残留的标志。
    # 这些文件是「上一轮」留下的状态，如果不清：
    #   - stop_speaking.flag 残留 -> 开局就以为该闭嘴
    #   - user_talking.flag 残留 -> 以为用户在说话，永远不出声
    # 文件方式的好处正在这里：状态持久在盘上，重启后能看清上一轮发生了什么。
    for stale in (STOP_FLAG, USER_TALK_FLAG, DISCARD_FLAG):
        try:
            os.remove(stale)
        except Exception:
            pass
    log("盯住会话文件: %s（只念这之后的新回答）" % os.path.basename(os.path.dirname(path)))
    threading.Thread(target=worker, daemon=True).start()

    tracked = path
    seen = stat_sig(tracked)
    while True:
        time.sleep(args.interval)
        newest = newest_session_file()
        if newest and newest != tracked:
            tracked = newest
            items = assistant_texts(read_records(tracked))
            last_seq = max([s for s, _ in items], default=0)
            seen = stat_sig(tracked)
            # 换会话了，轮号重新算。
            CUR_TURN = None
            VOICE_TURN_NO = None
            log("切换会话: %s" % os.path.basename(os.path.dirname(tracked)))
            continue
        sig = stat_sig(tracked)
        # 文件没变就跳过：以前每 1.5 秒把整个会话重解压一遍，会话长了纯属空转
        if sig is not None and sig != seen:
            seen = sig
            # 按「轮」分组处理：voice_turn 标记是一次性的（读完就删），
            # 所以只能在某一轮里第一次用到它时消费；
            # 同一轮后续的 assistant 消息（中间步骤、最终答案）都要念。
            for rec in read_records(tracked):
                seq = rec.get("seq")
                rtype = rec.get("type")
                if rtype == "turn/start":
                    # 不管 seq 是否被跳过都记轮号 —— 进程重启后 last_seq 会越过头几条，
                    # 靠事件触发就会漏。
                    started = (rec.get("data") or {}).get("turn")
                    if started is not None:
                        LATEST_TURN_START[0] = started
                    if seq is not None and seq > last_seq:
                        last_seq = seq
                        # 新的一轮开始：判断这一轮是不是语音问的
                        CUR_TURN = started
                        at, age = read_voice_turn()
                        if 0 <= age <= 300:
                            VOICE_TURN_NO = started
                            log("第 %s 轮：语音提问，这一轮的回答都会念" % started)
                        else:
                            VOICE_TURN_NO = None
                    continue
                if rtype == "turn/end":
                    # 这一轮结束了。
                    # turn/end 是「模型生成完」就写进文件的，那会儿朗读才刚开始 ——
                    # 所以这里记下结束的轮号，等真正念完再清标记。
                    ended = (rec.get("data") or {}).get("turn")
                    if ended is not None:
                        LAST_TURN_END[0] = ended
                    if seq is not None and seq > last_seq:
                        last_seq = seq
                    continue
                if seq is None or seq <= last_seq:
                    continue
                last_seq = seq
                if rtype != "assistant/message":
                    continue
                tno = turn_of(rec)
                if tno is None:
                    continue
                # 兜底：turn/start 到达时标记还没写下来，这会儿再试一次。
                if VOICE_TURN_NO is None and tno == CUR_TURN:
                    at, age = read_voice_turn()
                    if 0 <= age <= 300:
                        VOICE_TURN_NO = tno
                        log("第 %s 轮：语音提问（补判）" % tno)
                if tno != VOICE_TURN_NO:
                    continue
                text = spoken_text(rec)
                if not text:
                    continue
                with LOCK:
                    QUEUE.append(text)

        # 把智能体的真实状态写出来（界面据此显示「思考中 / 已就绪」）
        write_agent_state()

        # 这一轮念完了吗？（模型生成完 ≠ 念完）
        # 条件：这一轮已经出现过 turn/end（LAST_TURN_END >= 语音轮号），
        # 并且朗读队列已经排空、也没在放音 —— 这时才清标记，界面回「已就绪」。
        if VOICE_TURN_NO is not None and LAST_TURN_END[0] is not None \
                and LAST_TURN_END[0] >= VOICE_TURN_NO:
            with LOCK:
                idle = not QUEUE and not SPEAKING_ACTIVE[0]
            if idle:
                clear_voice_turn()
                log("第 %s 轮念完了，语音标记已清除" % VOICE_TURN_NO)
                VOICE_TURN_NO = None

        # 兜底：语音标记放太久（比如这一轮没写 turn/end）就清掉，
        # 别让界面一直卡在「思考中」。
        at, age = read_voice_turn()
        if at and age > 120:
            clear_voice_turn()

        # 看门狗：有活要干、但朗读线程 30 秒没动静，说明它卡死了，重启一个
        with LOCK:
            pending = len(QUEUE)
        if pending > 0 and (time.time() - BEAT["t"]) > 30:
            log("朗读线程疑似卡住（还有 %d 条没念），重启线程" % pending)
            try:
                with io.open(STOP_FLAG, "w", encoding="utf-8") as f:
                    f.write(str(time.time()))
            except Exception:
                pass
            time.sleep(0.5)
            try:
                os.remove(STOP_FLAG)
            except Exception:
                pass
            BEAT["t"] = time.time()
            # 代次 +1：老线程下一次循环就会发现自己是老代，主动退出。
            # 不这么做的话，两个 worker 会同时从队列取活，两段声音叠着念。
            WORKER_GEN[0] += 1
            threading.Thread(target=worker, daemon=True).start()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        STOP.set()
        print("\n已停止。")
