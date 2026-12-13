"""唤醒词回应：听到唤醒词时念一句短语，代替原来的「叮」声。

voice.json 里的 wake_response 字段：
    ""          → 保持原来的「叮」声
    "我在"      → 念「我在」
    "老板我在"  → 念「老板我在」
    任意文字    → 念这段文字

缓存（voice/cache/wake/）：
    每条（短语 + 音色 + 语速）对应一个 mp3，播之前先查缓存，命中就直接放，
    不联网合成。预设的四个选项可以一次性全部生成好（--presets）。
"""
import asyncio
import hashlib
import json
import os
import shutil
import time

HERE = os.path.dirname(os.path.abspath(__file__))

from paths import (  # noqa: E402  (必须在 HERE 之后导入)
    PKG_VOICE,
    ensure_data_dir,
    path_in_data,
    write_atomic,
)

# 数据目录（可写）：配置、缓存、预设、日志
DATA = ensure_data_dir()

VOICE_CFG = path_in_data("voice.json")
CACHE_MP3 = path_in_data("wake_response.mp3")
CACHE_TXT = path_in_data("wake_response.txt")
CACHE_DIR = path_in_data("cache", "wake")
# 随包分发的预设回应音频（只读模板，安装就在那儿，不用联网生成）。
# 实际用的那份在数据目录里 —— 用户换音色时重新生成到那儿，不动包里的。
PRESET_TEMPLATE_DIR = os.path.join(PKG_VOICE, "wake_presets")
PRESET_DIR = path_in_data("wake_presets")
PRESET_MANIFEST = path_in_data("wake_presets", "manifest.json")
DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural"

# 面板上那四个预设（第四个是空串 = 只响「叮」，不需要音频）
PRESETS = ["我在", "老板我在", "在，请讲"]


def _cfg():
    try:
        with open(VOICE_CFG, encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _voice_and_rate():
    cfg = _cfg()
    return (
        cfg.get("voice") or DEFAULT_VOICE,
        cfg.get("rate") or "+0%",
    )


def _key(phrase, voice=None, rate=None):
    """缓存键：短语 + 音色 + 语速 —— 换了音色或语速就得重新生成。"""
    if voice is None or rate is None:
        voice, rate = _voice_and_rate()
    raw = "%s|%s|%s" % (phrase, voice, rate)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]


def cache_path(phrase, voice=None, rate=None):
    return os.path.join(CACHE_DIR, "%s.mp3" % _key(phrase, voice, rate))


def _read_manifest(path=None):
    """读预设清单。默认读数据目录里那份（用户生成的那份）。"""
    try:
        with open(path or PRESET_MANIFEST, encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_manifest(voice, rate, items):
    """写预设清单到数据目录。

    用 write_atomic（临时文件 + 改名）—— 免得在 npm 安装时污染 pnpm store。
    """
    try:
        os.makedirs(PRESET_DIR, exist_ok=True)
        payload = json.dumps(
            {"voice": voice, "rate": rate, "items": items},
            ensure_ascii=False, indent=2)
        write_atomic(PRESET_MANIFEST, payload)
    except Exception:
        pass


def bundled_preset(phrase):
    """随包分发的预设音频（前提是音色/语速跟打包时一致）。

    打包时记录了音色和语速 —— 换了音色就不能用旧的，否则声音对不上。
    返回路径，没有或不匹配就返回 None。

    两级查找：
      1. 数据目录里的（用户换音色后重新生成到那儿）
      2. 包里的模板（首次启动、还没生成过）
    """
    if not phrase:
        return None
    for base, manifest_path in (
        (PRESET_DIR, PRESET_MANIFEST),
        (PRESET_TEMPLATE_DIR, os.path.join(PRESET_TEMPLATE_DIR, "manifest.json")),
    ):
        items = _read_manifest(manifest_path).get("items") or {}
        name = items.get(phrase)
        if not name:
            continue
        voice, rate = _voice_and_rate()
        manifest = _read_manifest(manifest_path)
        if manifest.get("voice") and manifest.get("voice") != voice:
            continue
        if manifest.get("rate") and manifest.get("rate") != rate:
            continue
        path = os.path.join(base, name)
        try:
            if os.path.exists(path) and os.path.getsize(path) > 0:
                return path
        except Exception:
            continue
    return None


def refresh_presets(force=False):
    """音色或语速变了就重新生成预设音频（生成到数据目录，不动包里的）。

    没变就直接跳过（不联网、不等合成）。
    返回 (ok, message)。
    """
    voice, rate = _voice_and_rate()
    manifest = _read_manifest()
    same = (
        not force
        and manifest.get("voice") == voice
        and manifest.get("rate") == rate
        and all(
            os.path.exists(os.path.join(PRESET_DIR, name))
            and os.path.getsize(os.path.join(PRESET_DIR, name)) > 0
            for name in (manifest.get("items") or {}).values()
        )
    )
    if same:
        return True, "音色没变，预设音频还是现成的（%s / %s）" % (voice, rate)
    try:
        os.makedirs(PRESET_DIR, exist_ok=True)
    except Exception as exc:
        return False, "建预设目录失败：%s" % exc
    # 数据目录里还没有预设时，先把包里的模板拷过来 —— 音色语速没变就不用联网重生成。
    if not manifest.get("items"):
        template = _read_manifest(os.path.join(PRESET_TEMPLATE_DIR, "manifest.json"))
        template_items = template.get("items") or {}
        if template.get("voice") == voice and template.get("rate") == rate:
            copied = {}
            for phrase, fname in template_items.items():
                src = os.path.join(PRESET_TEMPLATE_DIR, fname)
                dst = os.path.join(PRESET_DIR, fname)
                try:
                    if os.path.exists(src) and os.path.getsize(src) > 0:
                        shutil.copyfile(src, dst)
                        copied[phrase] = fname
                except Exception:
                    pass
            if copied:
                _write_manifest(voice, rate, copied)
                return True, "音色没变，直接用随包的预设音频（%s / %s）" % (voice, rate)
    names = {"我在": "w1.mp3", "老板我在": "w2.mp3", "在，请讲": "w3.mp3"}
    items = {}
    made = []
    for phrase, fname in names.items():
        target = os.path.join(PRESET_DIR, fname)
        try:
            _synth(target, phrase)
            items[phrase] = fname
            made.append(phrase)
        except Exception as exc:
            return False, "生成「%s」失败：%s" % (phrase, exc)
    _write_manifest(voice, rate, items)
    return True, "音色改成 %s / %s，预设音频已重新生成：%s" % (voice, rate, "、".join(made))


def cached(phrase, voice=None, rate=None):
    """缓存里有没有这条（有就直接放，不用联网）。

    要检查大小：合成中途失败会留下 0 字节的半成品文件，
    那个文件存在但播不出来。
    """
    if not phrase:
        return None
    path = cache_path(phrase, voice, rate)
    try:
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return path
    except Exception:
        return None
    return None


def text():
    """当前配置的回应短语；没配就是空串（= 保持「叮」）。"""
    value = _cfg().get("wake_response")
    return value.strip() if isinstance(value, str) else ""


def _synth(target, phrase):
    import edge_tts

    cfg = _cfg()
    voice = cfg.get("voice") or DEFAULT_VOICE
    rate = cfg.get("rate") or "+0%"

    async def go():
        comm = edge_tts.Communicate(phrase, voice, rate=rate)
        await comm.save(target)

    try:
        asyncio.run(go())
    except Exception:
        # 合成中断会留下 0 字节的半成品 —— 删掉，别让它冒充缓存
        try:
            if os.path.exists(target):
                os.remove(target)
        except Exception:
            pass
        raise
    # 保险：万一还是写出了空文件
    try:
        if os.path.getsize(target) <= 0:
            os.remove(target)
            raise RuntimeError("合成结果是空文件")
    except OSError:
        pass


def _write_cache_marker(phrase):
    try:
        write_atomic(CACHE_TXT, phrase)
    except Exception:
        pass


def _cached_phrase():
    try:
        with open(CACHE_TXT, encoding="utf-8") as handle:
            return handle.read().strip()
    except Exception:
        return ""


# 标点：识别结果里回应可能被加逗号（实测「老板我在」-> 「老板，我在」），
# 所以比对时要忽略标点。
_PUNCT = "，。！？、；：,.!?;:~…·「」『』（）()【】《》\"'　 \t\n"


def strip_response(recognized):
    """把识别文本**开头**的回应短语去掉。

    回应是在后台播的，麦克风会把它录进去。
    实测 ASR 能把回应和用户的话分开（「老板，我在现在还差什么东西吗」），
    所以这里把开头那段回应删掉，剩下的就是用户真正说的话。
    """
    phrase = text()
    if not phrase or not recognized:
        return recognized
    norm_phrase = "".join(ch for ch in phrase if ch not in _PUNCT)
    if not norm_phrase:
        return recognized
    chars = []
    positions = []
    for index, ch in enumerate(recognized):
        if ch not in _PUNCT:
            chars.append(ch)
            positions.append(index)
    if not "".join(chars).startswith(norm_phrase):
        return recognized
    # 回应结束的那个字符在原文中的位置
    end = positions[len(norm_phrase) - 1]
    rest = recognized[end + 1:].lstrip("，。！？、；：,.!?;:~…· ")
    return rest


def generate():
    """按当前 voice.json 重新合成缓存。返回 (ok, message)。"""
    phrase = text()
    if not phrase:
        return True, "未设置回应短语，保持「叮」声"
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        target = cache_path(phrase)
        _synth(target, phrase)
        _write_cache_marker(phrase)
        return True, "已生成回应音频：%s" % phrase
    except Exception as exc:
        return False, "生成失败：%s" % exc


def generate_presets(presets=None, force=False):
    """把预设的几个短语一次性全部合成好放进缓存。

    播的时候直接命中缓存，不联网合成 —— 唤醒响应就是即时的。
    已经缓存过的直接跳过（除非 force），所以重复调用不会重新请求。
    返回 (ok, message)。
    """
    items = presets if presets is not None else PRESETS
    voice, rate = _voice_and_rate()
    made = []
    skipped = []
    failed = []
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
    except Exception as exc:
        return False, "建缓存目录失败：%s" % exc
    for phrase in items:
        phrase = (phrase or "").strip()
        if not phrase:
            continue
        target = cache_path(phrase, voice, rate)
        if not force and os.path.exists(target) and os.path.getsize(target) > 0:
            skipped.append(phrase)
            continue
        # 坏文件（0 字节）先删掉再生成
        try:
            if os.path.exists(target):
                os.remove(target)
        except Exception:
            pass
        try:
            _synth(target, phrase)
            made.append(phrase)
        except Exception as exc:
            failed.append("%s（%s）" % (phrase, exc))
    if failed:
        return False, "已生成 %d 条，失败 %d 条：%s" % (len(made), len(failed), "；".join(failed))
    if skipped and not made:
        return True, "预设回应都已在缓存里（%s）" % "、".join(skipped)
    parts = []
    if made:
        parts.append("已生成 %d 条" % len(made))
    if skipped:
        parts.append("已有 %d 条跳过" % len(skipped))
    return True, "%s：%s" % ("，".join(parts), "、".join(made + skipped))


def cache_status():
    """缓存里现在有什么（给面板看）。"""
    voice, rate = _voice_and_rate()
    out = []
    for phrase in PRESETS:
        path = cache_path(phrase, voice, rate)
        out.append({
            "phrase": phrase,
            "file": os.path.basename(path),
            "exists": os.path.exists(path),
            "size": os.path.getsize(path) if os.path.exists(path) else 0
        })
    return out


def _beep(freq=880, ms=120):
    try:
        import winsound

        winsound.Beep(freq, ms)
    except Exception:
        print("\a", end="")


def _play_mci(path):
    """用 Windows 自带的 MCI 播音频。

    和 voice_speak.py 用的是同一套（那个是被实际验证过能出声的），
    winsound.PlaySound 在部分 Windows 上播 mp3 会静默失败。
    返回 (ok, 说明)。
    """
    import ctypes

    winmm = ctypes.WinDLL("winmm")
    alias = "wr%d" % os.getpid()
    buf = ctypes.create_unicode_buffer(128)
    try:
        winmm.mciSendStringW("close %s" % alias, None, 0, None)
    except Exception:
        pass
    device_type = "waveaudio" if str(path).lower().endswith(".wav") else "mpegvideo"
    rc = winmm.mciSendStringW(
        'open "%s" type %s alias %s' % (path, device_type, alias), buf, 128, None
    )
    if rc != 0:
        return False, "MCI open 失败 rc=%d (%s)" % (rc, buf.value)
    try:
        winmm.mciSendStringW("play %s" % alias, None, 0, None)
        mode = ctypes.create_unicode_buffer(32)
        while True:
            time.sleep(0.05)
            mode.value = ""
            winmm.mciSendStringW("status %s mode" % alias, mode, 32, None)
            if mode.value.strip().lower() != "playing":
                break
        return True, "ok"
    finally:
        try:
            winmm.mciSendStringW("close %s" % alias, None, 0, None)
        except Exception:
            pass


def play():
    """唤醒时调用：念回应短语；没配置或出错就退回「叮」。

    播完就返回，不做任何等待 —— 回应被自己的麦克风录进这一轮没关系，
    识别后用 strip_response() 把开头那截剥掉就行。
    """
    phrase = text()
    if not phrase:
        _beep()
        return 0.0

    # 找音频：先随包分发的预设，再缓存，最后才现场合成。
    # 预设和缓存都是纯本地播放，不联网、不等合成 —— 唤醒响应必须即时。
    target = bundled_preset(phrase) or cached(phrase)
    if target is None:
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            target = cache_path(phrase)
            _synth(target, phrase)
            _write_cache_marker(phrase)
        except Exception as exc:
            print("· 回应音频合成失败：%s，退回「叮」" % exc, flush=True)
            _beep()
            return 0.0

    started = time.time()
    try:
        ok, detail = _play_mci(target)
        if not ok:
            print("· 回应音频播放失败：%s，退回「叮」" % detail, flush=True)
            _beep()
            return 0.0
    except Exception as exc:
        print("· 回应音频播放异常：%s，退回「叮」" % exc, flush=True)
        _beep()
        return 0.0
    return time.time() - started


if __name__ == "__main__":
    import sys

    if "--generate" in sys.argv:
        ok, message = generate()
        print(message)
        sys.exit(0 if ok else 1)
    if "--presets" in sys.argv:
        # 把预设的几个短语全部合成好放进缓存目录
        ok, message = generate_presets()
        print(message)
        sys.exit(0 if ok else 1)
    if "--refresh-presets" in sys.argv:
        # 音色/语速变了就重新生成预设音频并覆盖包里那份
        ok, message = refresh_presets()
        print(message)
        sys.exit(0 if ok else 1)
    if "--cache-status" in sys.argv:
        print(json.dumps(cache_status(), ensure_ascii=False))
        sys.exit(0)
    if "--play" in sys.argv:
        # 面板的「试听」按钮用它：可以带一句短语，试听还没保存的值。
        # --play          → 念 voice.json 里配置的那句（优先用缓存）
        # --play "老板我在" → 念这一句（缓存有就放缓存，没有才临时合成）
        phrase = text()
        idx = sys.argv.index("--play")
        if len(sys.argv) > idx + 1:
            phrase = sys.argv[idx + 1].strip()
        if not phrase:
            print("未设置回应短语")
            sys.exit(0)
        target = cached(phrase)
        if target is None:
            # 临时合成到独立文件，不动正式缓存
            tmp = os.path.join(HERE, "_preview_%d.mp3" % os.getpid())
            try:
                _synth(tmp, phrase)
            except Exception as exc:
                print("合成失败：%s" % exc)
                sys.exit(1)
            ok, detail = _play_mci(tmp)
            try:
                os.remove(tmp)
            except Exception:
                pass
            print("已试听：%s（%s）" % (phrase, "正常" if ok else detail))
            sys.exit(0 if ok else 1)
        ok, detail = _play_mci(target)
        print("已试听：%s（%s）" % (phrase, "正常" if ok else detail))
        sys.exit(0 if ok else 1)
    print(text() or "(未设置)")
