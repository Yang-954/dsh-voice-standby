# 语音助手（dsh-voice-standby）

常驻待命的语音助手。喊一声唤醒词，它就应答并把你说的话转成文字发给智能体，智能体的回答再由它念出来。

## 能力

- **本地关键词唤醒** —— sherpa-onnx KWS 模型常驻监听麦克风，唤醒词可在面板里改
- **离线语音识别** —— SenseVoice（int8 ONNX）本地转写，音频不出本机
- **朗读回复** —— 按会话轮次分组朗读，支持随时打断
- **可视化配置** —— 右侧栏「语音助手」标签页

## 配置项

右侧栏「语音助手」面板可改：

| 项 | 说明 |
| --- | --- |
| 唤醒词 | 改完自动重新生成关键词文件 |
| 音色 / 语速 | edge-tts 在线音色 |
| 免唤醒秒数 | 说完一句话后继续等待的时长 |
| 识别延迟 | 分句静音判定阈值 |
| 发送前等待 | 识别完到真正发送之间的停顿 |
| 唤醒回应 | 唤醒时念什么（如「老板我在」），支持试听与三个预设 |
| 朗读字数上限 | 单次朗读的最大字符数 |

保存后会自动重启语音进程。

## 依赖

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| Python 运行时 | `~/.dsh/dsh-runtimes/*/dependencies/python` | DSH 自带 |
| sherpa-onnx | pip 包 | `pip install sherpa-onnx sounddevice numpy zstandard` |
| edge-tts | pip 包 | 朗读用，在线，需要联网 |
| KWS 模型 | `models/` | 关键词唤醒权重，随包分发 |
| SenseVoice | `~/.dsh/speech-to-text/sensevoice/` | 与 DSH 自带语音输入共用 |

## 状态

对话框左侧的状态点显示：已就绪 / 录音中 / 思考中 / 正在念 / 未运行。

「思考中」读的是智能体真实的会话轮次进度，不是时间戳猜测。

## 已知限制

- 朗读走 edge-tts 在线合成，需要联网；离线可改用 `VOICE_TTS=kokoro`（需另下本地模型）
- 唤醒模型只支持中文普通话
- 锁屏后浏览器可能被 Chromium 后台节流，文字取回会变慢

## 致谢

基于 [dsh-voice-bridge](https://github.com/kinglhy2006/dsh-voice-bridge)（MIT License）自研。
