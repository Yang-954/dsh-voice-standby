# dsh-voice-standby

语音助手（自研版）。本地关键词唤醒 + 离线语音识别 + 朗读 + 可视化配置面板。

基于 [dsh-voice-bridge](https://github.com/kinglhy2006/dsh-voice-bridge)（MIT License）自研，
不依赖上游更新 —— 遇到问题自己解决。

详见 `docs/DETAIL.md`（功能与限制）。

## 安装

在 DeepSeek Harness 的「插件」→「添加插件」里选本地目录：

```
D:\Ubuntu\DeepSeekHarness\packages\dsh-voice-standby
```

## 目录结构

```
lib/index.js        Host 半：进程生命周期、HTTP 接口、状态判定
lib/client.js       浏览器半：状态点 + 右侧栏面板（两个 apply 合并）
panel-host.js       面板的 Host 半（配置读写、试听、识别记录）
voice/              Python 脚本
  voice_listen.py     唤醒 + 识别
  voice_speak.py      朗读
  wake_response.py    唤醒回应（缓存 / 预设 / 剥离）
  notify.py           跨进程通知（Windows 命名事件）
  make_keywords.py    由唤醒词生成 KWS 关键词
  mic_probe.py        麦克风电平探针
  wake_presets/       预设回应音频 + manifest
models/             关键词唤醒模型（sherpa-onnx KWS，Apache-2.0）
```

## 架构

两个 Python 进程 + 一个 Node Host：

```
listen 进程 ──┬── 停止 / 用户说话 ──→ speak 进程
              │      文件 + 命名事件（双写）
              │
              └── 冷信号（纯文件）──→ Node Host ──→ 界面
                     recording.flag / followup.flag
                     agent_state.json / outbox.json
                     voice_turn.json / resume.flag
```

**为什么信号要双写**：文件负责状态持久化（进程崩了也能查最后状态），
命名事件负责通知（对方 0.01ms 内就知道，不用轮询）。
实测跨进程通知延迟 **0.0096 ms**，纯文件轮询要 **400~550 ms**。

**为什么要区分冷热**：10 个信号里只有 2 个（停止、用户说话）需要毫秒级响应，
其余 8 个允许几百毫秒延迟，留在文件里最简单。

## 已知限制

- 朗读走 edge-tts 在线合成，需要联网；离线可改用 `VOICE_TTS=kokoro`
  （需另下本地模型）
- 唤醒模型只支持中文普通话
- 仅 Windows

## 开发

```bash
# 自检（不碰麦克风、不出声）
python voice/voice_listen.py --selftest
python voice/voice_speak.py --selftest
python voice/notify.py
```

改动 `voice/` 下的文件后，重启语音进程即可生效
（插件装的是本地目录，改完点面板的「重启」）。

## 许可证

MIT。上游 dsh-voice-bridge 同样是 MIT。
模型权重不随本仓库分发，见 `models/NOTICE.md`。
