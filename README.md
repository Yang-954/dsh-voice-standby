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
lib/index.js         Host 半：进程生命周期、HTTP 接口、状态判定
lib/client.js        浏览器半：状态点 + 右侧栏面板（两个 apply 合并）
lib/data-dir.js      数据目录解析（DSH_HOME 优先，回落 ~/.dsh）
lib/model-manager.js 模型管理：检查、解压、修复
panel-host.js        面板的 Host 半（配置读写、试听、识别记录）
voice/               Python 脚本
  voice_listen.py     唤醒 + 识别
  voice_speak.py      朗读
  wake_response.py    唤醒回应（缓存 / 预设 / 剥离）
  notify.py           跨进程通知（Windows 命名事件）
  paths.py            路径解析 + 原子写
  make_keywords.py    由唤醒词生成 KWS 关键词
  mic_probe.py        麦克风电平探针
  wake_presets/       预设回应音频 + manifest
models/
  kws-models.tar.bz2  唤醒词模型压缩包（3.6MB，Apache-2.0）
```

## 唤醒词模型

模型是**一个压缩包**，不是一堆零散文件。

```
models/kws-models.tar.bz2          3.6MB
  └── sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01/
      ├── tokens.txt
      ├── encoder-epoch-12-...int8.onnx
      ├── decoder-epoch-12-...int8.onnx
      └── joiner-epoch-12-...int8.onnx
```

只含唤醒真正要用的 4 个文件 —— 不含 fp32 冗余版和测试音频。
原来 26 个 onnx 文件（git 后 16MB）压成一个 3.6MB 的压缩包。

**首次启动自动解压**到 `models/<模型目录>/`，解压出来的文件不进版本库。

### 修复模型

模型不全时（文件缺失 / 0 字节 / git-lfs 指针），面板上会出现「修复模型」按钮。
修复来源：

| 来源 | 说明 |
| --- | --- |
| **本地压缩包** | 包内那份、之前下载保存的、你自己放的。有就解压，**不联网**，**压缩包不删** |
| git 仓库（直连） | `raw.githubusercontent.com` —— 仓库还没上传，暂时禁用 |
| git 仓库（国内镜像） | `gh-proxy.com` 套 raw —— 同上，暂时禁用 |

打开远程源：把 `lib/model-manager.js` 里的 `REMOTE_ENABLED` 改成 `true`。

不涉及 HuggingFace —— 模型不从那儿取。

## 架构

两个 Python 进程 + 一个 Node Host：

```
                    ┌── 命名事件（通知，~0.01ms）──┐
listen 进程 ────────┼── 文件（状态留痕）───────────┼──→ speak 进程
                    │                             │
                    └── 文件 ──→ Node Host ←──────┘
                                 ▲    │  命名事件
                                   └──┴─┘  （Node 用 koffi 调 Win32 API）
```

**所有跨进程通知都用 Windows 命名事件**（`Global\DSHVoice_<名字>`）：

| 方向 | 发送方 | 接收方 | 实现 |
| --- | --- | --- | --- |
| 停止朗读 | listen / Node Host | speak | Python 用 `ctypes`，Node 用 `koffi` |
| 用户开口了 | listen | speak | 同上 |
| 状态变了 | speak | Node Host | Node 侧在 worker 线程里等 |

**文件是状态的最终来源，不是替代品** —— 事件只负责「马上告诉我变了」，
文件负责留痕：查日志、查 bug、进程崩了之后查最后状态都靠它。
两边分工，不是二选一。

实测跨进程通知延迟 **0.0096 ms**，纯文件轮询要 **400~550 ms**。

## 已知限制

- 朗读走 edge-tts 在线合成，需要联网；离线可改用 `VOICE_TTS=kokoro`
  （需另下本地模型）
- 唤醒模型只支持中文普通话
- 仅 Windows

## 数据与缓存

用户数据全在 `~/.dsh/dsh-voice-standby/`（可用 `VOICE_DATA_DIR` 覆盖），
包内只有只读的脚本和模型。

| 内容 | 位置 | 清理策略 |
| --- | --- | --- |
| 配置（音色、唤醒词） | 数据目录 | 不清 —— 这是用户数据 |
| 日志（voice/speak/transcript.log） | 数据目录 | 每个 5MB 轮转，只留 1 份备份 |
| 唤醒回应缓存 | `cache/wake/` | **全部保留** —— 换音色/语速会各留一份 |
| 唤醒回应预设 | `wake_presets/` | 数据目录里的是实际使用的那份，包内是模板 |
| 临时音频 `_speak_*.mp3` | 数据目录 | 播完即删；进程被强杀会残留，下次启动清理 |
| 状态信号（`*.flag` 等） | 数据目录 | 实时覆盖 |

回应缓存不设上限是有意的：一份缓存只有 7–10 KB，
留着的好处是换回之前的音色时不用重新合成。

## 卸载

卸载插件会自动删除 `~/.dsh/dsh-voice-standby/` 整个目录。
只是禁用插件不会删（配置还在，重新启用即可用）。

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
