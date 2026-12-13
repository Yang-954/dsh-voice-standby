# -*- coding: utf-8 -*-
"""语音助手 · 第 1 步：听到唤醒词 → 录音 → 中文转文字（全离线）

流程：
  1) 麦克风常开，只跑关键词检测（很省 CPU）
  2) 听到唤醒词 → 回应一声 → 开始录音
  3) 检测到 1 秒静音（或最长 10 秒）→ 停止录音
  4) 用 SenseVoice 转文字，打印并追加到 transcript.log

用法：
  python voice_listen.py --live --device 2
  python voice_listen.py --wav 某段话.wav          # 只测识别
"""
import argparse
import collections
import io
import json
import os
import re
import sys
import threading
import time

try:
    import numpy as np
except ImportError:  # 只有真处理音频时才必需；缺了给明确提示，别直接炸在 import 行
    np = None


def _sherpa():
    try:
        import sherpa_onnx
    except ImportError:
        raise SystemExit("缺 sherpa-onnx，先跑一次 install.ps1")
    return sherpa_onnx


def _require_numpy():
    if np is None:
        raise SystemExit("缺 numpy，先跑一次 install.ps1")


HERE = os.path.dirname(os.path.abspath(__file__))

from paths import (  # noqa: E402  (必须在 HERE 之后导入)
    PKG_VOICE,
    ensure_data_dir,
    path_in_data,
    path_in_pkg,
)

# 数据目录（可写）：配置、日志、缓存、状态
DATA = ensure_data_dir()

# 唤醒词源文件：主唤醒词 + @别名。想改唤醒词只改这个文件，代码里不写死。
KW_RAW = path_in_data("kw_raw.txt")


def _find_dir(relative, fallbacks=(), marker=None):
    """在脚本目录、上一级目录、以及给定兜底路径里找目录，找不到返回 None。

    marker 给了的话，目录里还得有这个文件才算数 ——
    否则「目录在但里面是空的」（解压没做完）也会被选中。
    """
    candidates = [os.path.join(PKG_VOICE, relative), os.path.join(os.path.dirname(PKG_VOICE), relative)]
    candidates.extend(fallbacks)
    for path in candidates:
        if not path or not os.path.isdir(path):
            continue
        if marker and not os.path.exists(os.path.join(path, marker)):
            continue
        return path
    return None


KWS_NAME = "sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01"
# 模型目录必须含 tokens.txt —— 只有目录在但里面是空的，说明解压没做完。
MODEL_DIR = (
    _find_dir(os.path.join("models", KWS_NAME), marker="tokens.txt")
    or os.path.join(PKG_VOICE, "models", KWS_NAME)
)

# SenseVoice 模型：优先用包内自带的，其次用 DSH 语音输入插件下载好的那份
SENSE_DIR = _find_dir(
    os.path.join("models", "sensevoice-onnx"),
    (
        os.path.join(
            os.path.expanduser("~"),
            ".dsh", "speech-to-text", "sensevoice", "models", "sensevoice-onnx",
        ),
    ),
)
SAMPLE_RATE = 16000
BLOCK = 1600  # 0.1 秒
# ponytail: 固定 3 倍增益，麦克风离得远/音量小也能听清；换设备或觉得太灵敏就调这里
GAIN = 3.0



def build_kws(keywords_file):
    sherpa_onnx = _sherpa()
    return sherpa_onnx.KeywordSpotter(
        tokens=os.path.join(MODEL_DIR, "tokens.txt"),
        encoder=os.path.join(MODEL_DIR, "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        decoder=os.path.join(MODEL_DIR, "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        joiner=os.path.join(MODEL_DIR, "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        keywords_file=keywords_file,
        # num_threads=1：实测这是最省的选择。
        #   num_threads=1 → 1.0 核    num_threads=2 → 4.0 核    num_threads=4 → 9.4 核
        # ONNX Runtime 自己还有一层 intra-op 线程池，所以这里的值会被乘。
        # 而 KWS 单线程能跑 500+ 块/秒，实时只要 10 块/秒 —— 单线程快 50 倍，
        # 多开线程纯属浪费（实测整机负载 28% → 18%）。
        num_threads=1,
        max_active_paths=4,
        num_trailing_blanks=1,
        keywords_score=2.5,        # 越大越容易触发（默认 1.0）
        keywords_threshold=0.10,   # 越小越容易触发（默认 0.25）
        provider="cpu",
    )


def build_asr(num_threads=4):
    if not SENSE_DIR:
        raise SystemExit(
            "找不到 SenseVoice 识别模型。请先跑一次 DSH 的语音输入（它会自动下载），"
            "或者把模型放到 VOICE\\..\\models\\sensevoice-onnx 目录下。"
        )
    sherpa_onnx = _sherpa()
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(SENSE_DIR, "model.int8.onnx"),
        tokens=os.path.join(SENSE_DIR, "tokens.txt"),
        num_threads=num_threads,
        language="zh",
        use_itn=True,
        provider="cpu",
    )


def transcribe(asr, samples):
    stream = asr.create_stream()
    stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(samples, dtype=np.float32))
    asr.decode_stream(stream)
    return stream.result.text.strip()


def _wake_response_bg():
    """在后台念回应短语，**不阻塞收音**。

    以前是同步播的，主循环会卡住两秒多：
      - 麦克风数据被 PortAudio 的环形缓冲区覆盖，这两秒说的话全丢
      - KWS 的音频流也断了 —— 实测唤醒词中途断流 2 秒会完全检测不到
    现在改成后台线程，主循环立刻接着收音，回应声录进来也没关系
    （ASR 能把回应和用户的话分开，识别后剥掉回应那截就行）。
    """
    with RESPONSE_LOCK:
        if RESPONSE_BUSY[0]:
            return
        RESPONSE_BUSY[0] = True
    try:
        from wake_response import play as _play

        _play()
    except Exception:
        beep()
    finally:
        with RESPONSE_LOCK:
            RESPONSE_BUSY[0] = False


def strip_wake_response(text):
    """把识别结果开头的回应短语去掉（回应是后台播的，会被麦克风录进去）。"""
    try:
        from wake_response import strip_response as _strip

        return _strip(text)
    except Exception:
        return text


def beep(freq=880, ms=120):
    try:
        import winsound
        winsound.Beep(freq, ms)
    except Exception:
        print("\a", end="")


OUTBOX = path_in_data("outbox.json")
SPEAK_FLAG = path_in_data("speaking.flag")
STOP_FLAG = path_in_data("stop_speaking.flag")
RESUME_FLAG = path_in_data("resume.flag")
VOICE_TURN = path_in_data("voice_turn.json")
RECORD_FLAG = path_in_data("recording.flag")
FOLLOWUP_FLAG = path_in_data("followup.flag")
VOICE_CFG = path_in_data("voice.json")
FOLLOWUP_DEFAULT = 25.0

# 「用户正在说话」信号：写了这个文件，朗读那边就不许出声。
# 这是「我说话时它不许读」的唯一依据 —— 之前是靠免唤醒窗口和 barge-in
# 两套互不相干的逻辑，结果喇叭回声被当成你说话，边说边读、误触发一起来了。
USER_TALK_FLAG = path_in_data("user_talking.flag")

# 「丢掉之前排队的」信号：新一轮语音提问时写，朗读那边把已排队的旧内容作废。
DISCARD_FLAG = path_in_data("discard_queue.flag")

# 唤醒回应是后台播的，这里保证同一时刻只播一个。
RESPONSE_LOCK = threading.Lock()
RESPONSE_BUSY = [False]

# 跨进程通知：让朗读那边立刻知道，不用等它 120ms 轮询一次。
# 文件仍然照写 —— 事件负责「马上通知」，文件负责「崩了也能查最后状态」。
try:
    from notify import Notifier

    _stop_notifier = Notifier("stop_speaking")
    _talk_notifier = Notifier("user_talking")
except Exception:
    class _NullNotifier:
        def fire(self):
            return False

    _stop_notifier = _NullNotifier()
    _talk_notifier = _NullNotifier()


def set_user_talking(on):
    """标记「用户正在说话」，朗读那边靠它闭嘴。

    只要标记在，朗读就不许开始播新的内容；
    已经在播的会被 barge-in 打断。
    文件给状态，事件给通知。
    """
    try:
        if on:
            with io.open(USER_TALK_FLAG, "w", encoding="utf-8") as f:
                f.write(str(time.time()))
            # 通知朗读那边：用户在说话了，别出声。
            _talk_notifier.fire()
        elif os.path.exists(USER_TALK_FLAG):
            os.remove(USER_TALK_FLAG)
    except Exception:
        pass


def request_stop():
    """让朗读立刻停嘴。

    文件给状态（崩了也能查），事件给通知（对方 0.1ms 内就知道）。
    """
    try:
        with io.open(STOP_FLAG, "w", encoding="utf-8") as f:
            f.write(str(time.time()))
    except Exception:
        pass
    _stop_notifier.fire()


# 打断（barge-in）的门限：它在念的时候，你一开口它就该闭嘴。
# 实测（2026-12-13，本机麦克风）：朗读回声 peak≈0.067 / rms≈0.015，
# 人说话 peak≈0.16+。所以峰值阈值取 0.10：离回声足够远，又在人声之下。
# 连续 0.3 秒才算「开口」，避免咳嗽、键盘声误触发。
BARGE_IN_RMS = 0.10
BARGE_IN_SECONDS = 0.30

# 免唤醒的起始检测阈值：必须明显高于回声电平，否则喇叭放音会把自己当成用户开口。
# 回声 rms≈0.015，人声 rms≈0.05+，取 0.035 留出余量。
ONSET_RMS = 0.035


def followup_seconds():
    """一句回答念完之后，再免唤醒听多少秒（0 = 关掉，每次都要喊名字）。

    谷歌「继续对话」、亚马逊 Follow-up 都是这个思路：趁你还没走开，
    留一小段时间不用喊唤醒词。voice.json 里写 followup_seconds 可改。
    """
    try:
        with io.open(VOICE_CFG, "r", encoding="utf-8") as f:
            value = float(json.load(f).get("followup_seconds", FOLLOWUP_DEFAULT))
    except Exception:
        return FOLLOWUP_DEFAULT
    return max(0.0, min(value, 120.0))


def set_recording(on):
    """录音时写个标记，界面靠它显示「录音中」。录完立刻删，界面才知道该切走了。"""
    try:
        if on:
            with io.open(RECORD_FLAG, "w", encoding="utf-8") as f:
                f.write(str(time.time()))
        elif os.path.exists(RECORD_FLAG):
            os.remove(RECORD_FLAG)
    except Exception:
        pass


def set_followup(on):
    """免唤醒窗口开着时留个标记，界面显示「直接说」。"""
    try:
        if on:
            with io.open(FOLLOWUP_FLAG, "w", encoding="utf-8") as f:
                f.write(str(time.time()))
        elif os.path.exists(FOLLOWUP_FLAG):
            os.remove(FOLLOWUP_FLAG)
    except Exception:
        pass

RESUME_WORDS = {"续", "继续", "继续吧", "继续啊", "接着", "接着吧", "接着说", "继续讲", "继续刚才的", "往下说", "讲下去", "再继续", "接着说下去"}


def _wake_phrases():
    """从 kw_raw.txt 读唤醒词。

    格式是「主唤醒词 @别名1 @别名2」，别名可以写任意多个。
    读不到就返回空串 —— 宁可没有唤醒词，也不要用一个写死在代码里的名字：
    唤醒词改了之后代码里的默认值会变成第二真相源，迟早对不上。
    """
    try:
        with open(KW_RAW, "r", encoding="utf-8") as handle:
            raw = handle.read().strip()
    except Exception:
        raw = ""
    for part in raw.split():
        part = part.lstrip("@")
        if part and " " not in part:
            return part
    return ""


def _wake_prefixes():
    """唤醒词前缀表：主词 + kw_raw.txt 里 @ 后面的所有别名。

    语音识别不一定把唤醒词听全，所以别名用来容错匹配。
    别名全部来自配置文件，代码里不写死任何一个词。
    """
    phrase = _wake_phrases()
    candidates = [phrase]
    try:
        with open(KW_RAW, "r", encoding="utf-8") as handle:
            raw = handle.read().strip()
    except Exception:
        raw = ""
    for part in raw.split():
        if part.startswith("@"):
            alias = part[1:].strip()
            if alias:
                candidates.append(alias)
    # 去重且保持顺序
    seen = set()
    ordered = []
    for item in candidates:
        if item and item not in seen:
            seen.add(item)
            ordered.append(item)
    return tuple(ordered)


WAKE_PREFIXES = _wake_prefixes()

# 「停」类指令：只用来打断朗读，绝不发给模型
STOP_WORDS = {
    "停", "停停", "停下", "停一下", "暂停", "打住", "别念", "别念了", "不要念", "不要念了",
    "不用念", "不用念了", "别说了", "闭嘴", "安静", "住口", "消停",
}
STOP_HINTS = ("别念", "不要念", "不用念", "闭嘴", "安静", "住口", "停")


def _strip_wake(text):
    """去掉开头的称呼，「<唤醒词>，继续」和「继续」要能分到一起。"""
    cleaned = re.sub(r"[\s。，、！？!?.,]", "", text or "")
    for prefix in WAKE_PREFIXES:
        if cleaned.startswith(prefix):
            return cleaned[len(prefix):]
    return cleaned


def is_stop_command(text):
    """「停 / 别念了 / 闭嘴」这类话是打断指令，不能当成问题发给模型。"""
    cleaned = _strip_wake(text)
    if not cleaned:
        return False
    if cleaned in STOP_WORDS:
        return True
    return len(cleaned) <= 6 and any(hint in cleaned for hint in STOP_HINTS)


def is_resume_command(text):
    """用户说「继续」这类短指令时，交给朗读程序接着念，不打扰模型。

    口头上常常连着说"<唤醒词>，继续"，所以先去掉开头的称呼再判断。
    """
    cleaned = _strip_wake(text)
    if cleaned in RESUME_WORDS:
        return True
    return len(cleaned) <= 4 and ("继续" in cleaned or cleaned.endswith("续"))


def publish(text):
    """把转写结果写进 outbox.json，DSH 的 dsh-voice-bridge 插件会取走并插入输入框。"""
    seq = 0
    try:
        with io.open(OUTBOX, "r", encoding="utf-8") as f:
            seq = int(json.load(f).get("seq", 0))
    except Exception:
        seq = 0
    payload = {"seq": seq + 1, "text": text, "ts": time.time()}
    tmp = OUTBOX + ".tmp"
    try:
        with io.open(tmp, "w", encoding="utf-8") as f:
            f.write(json.dumps(payload, ensure_ascii=False))
        os.replace(tmp, OUTBOX)
        return True
    except Exception as exc:
        print("写入 outbox 失败: %s" % exc, flush=True)
        return False


def read_wav(path):
    import wave
    _require_numpy()
    with wave.open(path, "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise SystemExit("只支持 16bit 单声道 wav: " + path)
        sr = w.getframerate()
        data = w.readframes(w.getnframes())
    return sr, np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def run_wav(args):
    sr, samples = read_wav(args.wav)
    if sr != SAMPLE_RATE:
        raise SystemExit("采样率需 16000，实际 %d" % sr)
    asr = build_asr()
    t0 = time.time()
    text = transcribe(asr, samples)
    print("识别结果（%.2fs）：%s" % (time.time() - t0, text or "（空）"))
    return 0


def rotate_log(path, limit=5 * 1024 * 1024):
    """日志超过 5MB 就改名一次，长期开着别把盘塞满。"""
    try:
        if os.path.getsize(path) > limit:
            os.replace(path, path + ".1")
    except Exception:
        pass


def run_live(args):
    import sounddevice as sd

    _require_numpy()
    kws = build_kws(args.keywords)
    asr = build_asr()
    transcript = path_in_data("transcript.log")
    rotate_log(transcript)
    log = io.open(transcript, "a", encoding="utf-8", newline="\n")
    print("已就绪：先说「%s」，听到回应后说你要说的话。" % _wake_phrases(), flush=True)
    set_recording(False)  # 上次要是崩在录音中途，会留下一个过期的标记
    set_followup(False)
    set_user_talking(False)  # 同理：崩在说话中途会残留「用户正在说话」

    stream = kws.create_stream()
    listening = False
    speech_started = False
    buf = []
    silence = 0.0
    started = 0.0
    loud = 0.0
    wake_at = 0.0
    peak_seen = 0.0
    was_speaking = False
    follow_until = 0.0
    onset = 0.0
    onset_rms = max(args.silence_rms * 1.5, ONSET_RMS)  # 必须明显高于回声电平
    recent = collections.deque(maxlen=6)  # 最近 0.6 秒，免唤醒起头时补回去
    # 打断（barge-in）用的状态
    barge_loud = 0.0
    interrupting = False
    # 「用户正在说话」的本地镜像：标记文件在，朗读那边就知道该闭嘴
    user_talking = False

    def i_am_speaking():
        """朗读程序正在放音时，麦克风会听到自己的声音——这段时间不做唤醒判断。"""
        try:
            return (time.time() - os.path.getmtime(SPEAK_FLAG)) < 1.5
        except Exception:
            return False

    def mark_user_talking(on):
        """本地状态 + 标记文件一起改，朗读那边靠文件知道用户开口了。"""
        nonlocal user_talking
        if user_talking == on:
            return
        user_talking = on
        set_user_talking(on)

    def finish():
        nonlocal buf, listening, silence, started, speech_started
        set_recording(False)  # 收音一停，界面上就该从「录音中」切成「思考中」
        if buf:
            audio = np.concatenate(buf)
            dur = len(audio) / float(SAMPLE_RATE)
            if dur > 0.3:
                t_rec = time.time()
                text = transcribe(asr, audio)
                # 回应是后台播的，会被麦克风录进来 —— 识别后把开头那截回应去掉
                stripped = strip_wake_response(text)
                if stripped != text:
                    print("· 去掉回应：%r -> %r" % (text[:20], stripped[:20]), flush=True)
                    text = stripped
                print("· 时序：唤醒后收音 %.1fs，识别 %.1fs（共 %.1fs）" % (
                    t_rec - wake_at, time.time() - t_rec, time.time() - wake_at), flush=True)
                line = "%s [%.1fs] %s" % (time.strftime("%H:%M:%S"), dur, text or "（空）")
                print("你：" + (text or "（空）"), flush=True)
                log.write(line + "\n")
                log.flush()
                if text:
                    beep(523, 80)  # 「咚」：这段说完了，开始识别/发送
                if text and not args.no_publish:
                    if not re.sub(r"[^\w\u4e00-\u9fff]", "", text):
                        print("· 只识别到标点，忽略这次", flush=True)
                        text = ""
                if text and not args.no_publish:
                    if is_stop_command(text):
                        # 「停 / 别念了」是打断指令，只让朗读闭嘴，不进对话
                        request_stop()
                        print("· 收到「停」，不念了（没发给模型）", flush=True)
                    elif is_resume_command(text):
                        # 「继续」是给朗读程序用的，不进对话、不麻烦模型
                        try:
                            now_ts = time.time()
                            with io.open(RESUME_FLAG, "w", encoding="utf-8") as f:
                                f.write(str(now_ts))
                            with io.open(RESUME_FLAG + ".stamp", "w", encoding="utf-8") as f2:
                                f2.write(str(now_ts))
                            print("· 让它接着刚才的话念", flush=True)
                        except Exception:
                            publish(text)
                    else:
                        publish(text)
                        # 同时留个标记：这一轮是语音来的，回答要念出来
                        try:
                            with io.open(VOICE_TURN, "w", encoding="utf-8") as fv:
                                fv.write(json.dumps({"at": int(time.time() * 1000)}))
                        except Exception:
                            pass
                        # 「我说完话之后，我说话之前的内容就不需要读了」：
                        # 新一轮语音提问 = 之前那些没念的内容作废。
                        # 写这个文件告诉朗读那边：把队列里已有的内容丢掉。
                        try:
                            with io.open(DISCARD_FLAG, "w", encoding="utf-8") as fd:
                                fd.write(str(time.time()))
                        except Exception:
                            pass
        # 识别与发送都完成了，用户不再说话 —— 朗读可以恢复出声。
        # 注意放在 publish 之后：publish 到模型生成回答要几秒，
        # 那段时间用户是安静的，朗读那边自己判断。
        mark_user_talking(False)
        buf, listening, silence, started, speech_started = [], False, 0.0, 0.0, False

    try:
        with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="float32",
                            blocksize=BLOCK, device=args.device) as mic:
            while True:
                block, _ = mic.read(BLOCK)
                frame = np.ascontiguousarray(block.reshape(-1), dtype=np.float32)
                if not listening:
                    # 放音期间也照常做唤醒检测——这样你可以在我说到一半时打断我
                    speaking_now = i_am_speaking()
                    now = time.time()
                    if speaking_now:
                        # 正在念：免唤醒窗口先收起，这会儿只认唤醒词来打断
                        was_speaking = True
                        if follow_until:
                            follow_until = 0.0
                            set_followup(False)
                    elif was_speaking:
                        # 刚念完：开一个免唤醒窗口，这段里直接开口问，不用喊名字
                        was_speaking = False
                        window = followup_seconds()
                        if window > 0:
                            follow_until = now + window
                            onset = 0.0
                            set_followup(True)
                            print("· 免唤醒窗口 %.0f 秒：直接说话就行" % window, flush=True)
                    if follow_until and (now > follow_until or not os.path.exists(FOLLOWUP_FLAG)):
                        # 到点了，或者界面那边发现你在打字、把标记删了 —— 都退出免唤醒
                        follow_until = 0.0
                        set_followup(False)
                    recent.append(frame)
                    stream.accept_waveform(SAMPLE_RATE, frame)
                    peak = float(np.abs(frame).max())
                    # 回声电平：喇叭放音时麦克风会收进去。
                    # 实测回声 peak≈0.067 / rms≈0.015；人声 peak≈0.16+ / rms≈0.05+。
                    # 免唤醒和 barge-in 都必须站在回声之上，否则会把自己当用户。
                    rms_now = float(np.sqrt(np.mean((frame * GAIN) ** 2)))
                    if peak > 0.05:
                        loud += BLOCK / SAMPLE_RATE
                        if loud >= 1.2:
                            print("· 听到大声但没认出唤喊词（峰值 %.2f），继续监听" % peak, flush=True)
                            loud = 0.0
                    else:
                        loud = 0.0

                    # 打断（barge-in）：它在念的时候，你一开口它就该闭嘴。
                    # 不用喊唤醒词 —— 人的声音比喇叭残留响一个数量级。
                    if speaking_now:
                        if interrupting:
                            pass
                        elif peak > BARGE_IN_RMS:
                            barge_loud += BLOCK / SAMPLE_RATE
                            if barge_loud >= BARGE_IN_SECONDS:
                                interrupting = True
                                barge_loud = 0.0
                                loud = 0.0
                                # 告诉朗读那边：用户开口了，闭嘴。
                                mark_user_talking(True)
                                request_stop()
                                print("· 你开口了 —— 打断朗读", flush=True)
                        else:
                            barge_loud = 0.0
                    else:
                        # 朗读停了，重置打断状态，等下一轮
                        interrupting = False
                        barge_loud = 0.0
                    while kws.is_ready(stream):
                        kws.decode_stream(stream)
                        if kws.get_result(stream):
                            loud = 0.0
                            if speaking_now:
                                # 打断：让正在放音的朗读立刻停嘴
                                request_stop()
                            # 用户开口了 —— 朗读那边从这一刻起不许出声
                            mark_user_talking(True)
                            # 后台播回应，主循环立刻接着收音
                            threading.Thread(
                                target=_wake_response_bg, daemon=True
                            ).start()
                            wake_at = time.time()
                            print("· 我在听…", flush=True)
                            listening = True
                            set_recording(True)
                            started = time.time()
                            buf, silence, peak_seen = [], 0.0, 0.0
                            follow_until, onset = 0.0, 0.0
                            set_followup(False)
                            recent.clear()
                            break
                    # 免唤醒：窗口内连着听到 0.4 秒人声就直接开始录，不用再喊名字。
                    # 关键：必须排除喇叭回声 —— 朗读刚结束时窗口会开，
                    # 而回声 rms≈0.015 会比旧的 onset 门槛还高，
                    # 于是它把自己的声音当成你开口，识别成乱码再发给模型。
                    if not listening and not speaking_now and follow_until > now:
                        if rms_now >= onset_rms:
                            onset = onset + BLOCK / SAMPLE_RATE
                        else:
                            onset = 0.0
                        if onset >= 0.4:
                            beep()
                            wake_at = time.time()
                            print("· 免唤醒：听到你开口了", flush=True)
                            listening = True
                            set_recording(True)
                            mark_user_talking(True)
                            started = time.time()
                            # 把刚才缓存的 0.6 秒补回去，起头的字不会被吃掉
                            buf = [np.ascontiguousarray(f * GAIN, dtype=np.float32) for f in recent]
                            silence, peak_seen, speech_started = 0.0, 0.0, True
                            follow_until, onset = 0.0, 0.0
                            set_followup(False)
                            recent.clear()
                            continue
                else:
                    # 录音阶段放大再判断/识别：说话轻的时候静音检测才不会误判成「说完了」
                    frame = np.ascontiguousarray(frame * GAIN, dtype=np.float32)
                    buf.append(frame)
                    rms = float(np.sqrt(np.mean(frame ** 2)))
                    if rms > peak_seen:
                        peak_seen = rms
                    now = time.time()
                    if rms >= args.silence_rms:
                        # 有声音：标记「已经开始说话」，并重置静音计时
                        if not speech_started:
                            speech_started = True
                        silence = 0.0
                    elif speech_started:
                        silence += BLOCK / SAMPLE_RATE
                    # 还没开口：等 grace 秒，超时就放弃这次唤醒
                    if not speech_started and (now - started) > args.grace_seconds:
                        print("· 没听到说话（最大音量 %.3f，门槛 %.3f），退回去等唤醒。" % (
                            peak_seen, args.silence_rms), flush=True)
                        set_recording(False)
                        buf, listening, silence, speech_started = [], False, 0.0, False
                        stream = kws.create_stream()
                        continue
                    done = (speech_started and silence >= args.silence_time) or \
                           (now - started) > args.max_seconds
                    if done:
                        finish()
                        speech_started = False
                        stream = kws.create_stream()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        log.close()
    return 0


def run_selftest():
    """自检：不碰麦克风、不装依赖也能跑，确认「停 / 继续」这类话分得对。"""
    # 用当前唤醒词，这样改了 kw_raw.txt 之后自检也跟着变。
    wake = _wake_phrases()
    should_stop = ["停", wake + "，停一下", "别念了。", "闭嘴", wake + "，安静", "不用念了"]
    should_not_stop = [
        "继续", wake, "今天天气怎么样", "停下来讲个笑话", "帮我停一下那个服务", "停战协议是什么",
    ]
    should_resume = ["继续", wake + "，继续", "接着说", "续"]
    should_not_resume = ["继续这个话题的深入分析", wake + "，帮我查一下续费日期"]

    for t in should_stop:
        assert is_stop_command(t), "该判成停：%s" % t
    for t in should_not_stop:
        assert not is_stop_command(t), "不该判成停：%s" % t
    for t in should_resume:
        assert is_resume_command(t), "该判成继续：%s" % t
    for t in should_not_resume:
        assert not is_resume_command(t), "不该判成继续：%s" % t

    print("selftest ok: 停 %d 例 / 非停 %d 例 / 继续 %d 例 / 非继续 %d 例" % (
        len(should_stop), len(should_not_stop), len(should_resume), len(should_not_resume)))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", action="store_true")
    ap.add_argument("--wav")
    ap.add_argument("--selftest", action="store_true", help="只自检文本分类逻辑，不碰麦克风")
    ap.add_argument("--device", type=int, default=None)
    ap.add_argument("--keywords", default=path_in_data("keywords.txt"))
    ap.add_argument("--silence-rms", type=float, default=0.006)
    ap.add_argument("--silence-time", type=float, default=2.5)
    ap.add_argument("--max-seconds", type=float, default=45.0)
    ap.add_argument("--grace-seconds", type=float, default=8.0)
    ap.add_argument("--no-publish", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return run_selftest()
    if args.wav:
        return run_wav(args)
    if args.live:
        return run_live(args)
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
