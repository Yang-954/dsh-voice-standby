/**
 * dsh-voice-standby —— 界面那一面。
 *
 * 挂在 `conversation.input.left`（**列表**槽位）上，不渲染常驻内容，
 * 只为拿到标准属性 `inputActions`：
 *   - insertText(text, span) 原生插入，不抢焦点、可编辑、可撤销
 *   - submit()               插入后自动发送
 *
 * 这一版加了「语音确认条」：识别出来的话先填进输入框，浮一条
 * “N 秒后自动发送 / 现在发送 / 等等”，到点才发。说一半停了也不会立刻发出去。
 *
 * 朗读由服务端那边的 voice_speak.py 负责，这里不掺和。
 *
 * 注意：绝不能挂 `conversation.input.activity` —— 那是**单占位**槽位，
 * 自带语音输入插件正占着它；再挂一个会让它启动失败，整个应用起不来。
 */
window.__ModuleLoader__.load({
  id: 'dsh-voice-standby',
  factory: (require) => {
    var module = { exports: {} }

    const React = require('react')
    const STORAGE_KEY = 'dsh-voice-standby.last-seq'

    // 录音/思考/朗读的状态点，靠服务端算好（它能看到那几个标记文件）
    //
    // 颜色一律用 DSH 的主题变量（--dsw-alias-*），不要写死具体色值 ——
    // 这些变量在浅色/深色主题下有各自的值，写死的话浅色主题下就看不见了。
    // （之前「正在念」写的是纯白，浅色主题下白底白字，完全隐形。）
    const STATE_STYLE = {
      idle: {
        color: 'var(--dsw-alias-state-success-primary)',
        text: '已就绪',
        tip: '喊唤醒词就能说话'
      },
      followup: {
        color: 'var(--dsw-alias-brand-primary)',
        text: '直接说',
        tip: '免唤醒中，不用喊名字，直接开口'
      },
      recording: {
        color: 'var(--dsw-alias-state-error-primary)',
        text: '录音中',
        tip: '正在听你说，停 2.5 秒自动结束'
      },
      thinking: {
        color: 'var(--dsw-alias-state-warn-primary)',
        text: '思考中',
        tip: '话已经发出去了，等我回答'
      },
      confirming: {
        color: 'var(--dsw-alias-state-warn-primary)',
        text: '确认中',
        tip: '识别完了，等你确认 —— 点「现在发送」或等它自己发'
      },
      speaking: {
        // 主文字色：深色主题下≈白（跟原来一样），浅色主题下≈深（能看见）
        color: 'var(--dsw-alias-label-primary)',
        text: '正在念',
        tip: '念的时候喊唤醒词可以打断'
      },
      down: {
        color: 'var(--dsw-alias-state-error-primary)',
        text: '未就绪',
        tip: '麦克风或后台进程没起来'
      }
    }

    function readLast() {
      try {
        return Number(window.localStorage.getItem(STORAGE_KEY) || 0) || 0
      } catch {
        return 0
      }
    }

    function writeLast(seq) {
      try {
        window.localStorage.setItem(STORAGE_KEY, String(seq))
      } catch {
        /* 忽略 */
      }
    }

    const btnStyle = {
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-interactive-bg-hover)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 12,
      padding: '3px 8px',
      borderRadius: 5,
      cursor: 'pointer'
    }





    function VoiceBridge(props) {
      const inputActions = props && props.inputActions
      const lastRef = React.useRef(readLast())
      const missRef = React.useRef(0)
      const actionsRef = React.useRef(inputActions)
      actionsRef.current = inputActions
      const [problem, setProblem] = React.useState(null)
      const [voiceState, setVoiceState] = React.useState('idle')
      // 免唤醒窗口开着时，只要你开始打字，就把它真正关掉（不再监听，要说话得重新喊名字）
      const stateRef = React.useRef('idle')
      const lastOffRef = React.useRef(0)
      // pending: { seq, left, deadline } —— 已填进输入框、等确认的那句话
      const [pending, setPending] = React.useState(null)
      const deadline = pending && pending.deadline
      // 语音发送方式：queue（排队等这轮跑完）/ steer（插话，塞进正在跑的那轮）
      const sendModeRef = React.useRef('queue')
      // 当前会话 ID —— 插槽的 standardProps 里就有，比自己猜靠谱
      const sessionIdRef = React.useRef('')
      sessionIdRef.current = (props && props.sessionId) || sessionIdRef.current
      // 这次识别出来的文本。
      //
      // 不去读输入框的当前内容 —— 那得调 useInput() 这个 hook，
      // 而它在某些渲染里可能不存在；条件调用会违反 Hooks 规则
      // （渲染之间 hook 数量变了 → React 崩掉整个组件树，
      //   状态点会整个消失）。这里直接记下识别到的原文。
      const pendingTextRef = React.useRef('')

      const sendNow = React.useCallback(async () => {
        setPending(null)
        const actions = actionsRef.current
        if (!actions) return
        const mode = sendModeRef.current
        try {
          if (mode === 'steer') {
            // 插话：走 Host 半的 /send（那边能指定 mode=steer）。
            //
            // 为什么不在这里直接调会话接口：插槽给的 inputActions.submit()
            // 写死了 queue，而第三方客户端插件拿不到 remote 服务
            // （inject 'remote' / 'remote.session' 会让整个插件加载失败）。
            const text = pendingTextRef.current
            if (!text.trim()) throw new Error('没有要发的内容')
            const response = await fetch('/api/voice-standby/send', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                text,
                mode: 'steer',
                sessionId: sessionIdRef.current || ''
              })
            })
            const data = await response.json()
            if (!data || data.ok !== true) {
              throw new Error((data && data.message) || '插话发送失败')
            }
            actions.setDraft('')
          } else {
            actions.submit()
          }
          // 告诉朗读进程：这一轮是用嘴说的，回答要念出来
          fetch('/api/voice-standby/voice-turn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ at: Date.now() })
          }).catch(() => undefined)
        } catch {
          /* 插话失败就退回普通排队发送 —— 至少别把话丢了 */
          try {
            actions.submit()
          } catch {
            /* 发送失败就留给你手动点 */
          }
        }
      }, [])

      // 你在打字，就说明这轮不打算用嘴说了：把免唤醒窗口关掉，回到「喊名字」模式
      React.useEffect(() => {
        const onKey = (e) => {
          const typing = e.isComposing || e.key === 'Process' || e.key === 'Enter' ||
            e.key === 'Backspace' || (e.key && e.key.length === 1)
          if (!typing || stateRef.current !== 'followup') return
          if (Date.now() - lastOffRef.current < 800) return
          lastOffRef.current = Date.now()
          stateRef.current = 'idle'
          setVoiceState('idle')
          fetch('/api/voice-standby/followup-off', { method: 'POST' }).catch(() => undefined)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [])

      // 倒计时：到点自动发送；点「等等」或「现在发送」会清掉 pending
      React.useEffect(() => {
        if (!deadline) return undefined
        const id = window.setInterval(() => {
          const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
          if (left > 0) {
            setPending((cur) => (cur ? { ...cur, left } : cur))
            return
          }
          window.clearInterval(id)
          sendNow()
        }, 250)
        return () => window.clearInterval(id)
      }, [deadline, sendNow])

      React.useEffect(() => {
        if (!inputActions || typeof inputActions.insertText !== 'function') return undefined
        let stopped = false

        // 后台没在监听就显示一行提示；连续 8 次（约 5 秒）都没起来才算数，避免启动那一下闪一下
        const noteHealth = (data) => {
          const broken = !data.listen || !!data.error
          missRef.current = broken ? missRef.current + 1 : 0
          if (missRef.current >= 8) setProblem(data.error || '语音助手没在听（麦克风/进程没起来）')
          else if (missRef.current === 0) setProblem(null)
        }

        const tick = async () => {
          try {
            const res = await fetch('/api/voice-standby/latest', { cache: 'no-store' })
            if (!res.ok) return
            const data = await res.json()
            if (stopped || !data) return
            noteHealth(data)
            if (typeof data.state === 'string') {
              stateRef.current = data.state
              setVoiceState(data.state)
            }
            // 语音发送方式：排队还是插话（面板上可改，改完立刻生效）
            if (data.sendMode === 'steer' || data.sendMode === 'queue') {
              sendModeRef.current = data.sendMode
            }
            // 「发送前等待」多少秒 —— 服务端从配置给，面板上可改
            if (data.seq <= lastRef.current) return
            if (!data.text) {
              lastRef.current = data.seq
              writeLast(data.seq)
              return
            }
            const span = inputActions.captureInsertion()
            const inserted = inputActions.insertText(data.text, span)
            // 插入被拒（草稿版本变了 / 编辑器不可编辑）就保持未读，下个周期重试
            if (!inserted) return
            lastRef.current = data.seq
            writeLast(data.seq)
            // 记下这次识别到的文本（插话发送时要用）
            pendingTextRef.current = data.text
            fetch('/api/voice-standby/ack', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ seq: data.seq })
            }).catch(() => undefined)
            // 先不发送：浮一条确认条，给几秒钟时间反悔/补话
            const seconds = Math.max(0, Math.round(Number(data.confirmSeconds) || 0))
            setPending({
              seq: data.seq,
              left: seconds,
              deadline: Date.now() + seconds * 1000
            })
          } catch {
            /* 服务端没起来就下一轮再试 */
          }
        }

        tick()
        const timer = window.setInterval(tick, 700)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [inputActions])

      // 出问题时挤一小段红字（鼠标悬停看原因）
      //
      // 等待确认的阶段显示「确认中」，不是「思考中」——
      // 话还没发出去呢，「思考中」会让人以为已经发出去了。
      const shownState = pending ? 'confirming' : voiceState
      const st = STATE_STYLE[shownState] || STATE_STYLE.idle

      /**
       * 正在朗读时，点这个状态点就停 —— 别把剩下的念完。
       *
       * 状态点在输入框左边，平时只是显示（鼠标是 help 指针）。
       * 正在念的时候变成可点的按钮（pointer + 变亮），
       * 点一下 → 写停止标记 → speak 进程最多 50ms 就闭嘴。
       */
      const stopSpeakingNow = () => {
        fetch('/api/voice-standby/panel/stop-speak', { method: 'POST' }).catch(() => undefined)
      }
      const speaking = voiceState === 'speaking'
      const pill = React.createElement(
        'span',
        {
          title: speaking ? '正在朗读 —— 点一下就停' : problem || st.tip,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontFamily: '"Cascadia Mono", "Noto Sans SC", "Microsoft YaHei", monospace',
            fontSize: 13,
            fontWeight: speaking ? 700 : 500,
            color: st.color,
            marginRight: 6,
            whiteSpace: 'nowrap',
            cursor: speaking ? 'pointer' : 'help',
            padding: speaking ? '2px 8px' : undefined,
            borderRadius: speaking ? 6 : undefined,
            background: speaking ? 'var(--dsw-alias-interactive-bg-hover)' : undefined
          },
          onClick: speaking ? stopSpeakingNow : undefined
        },
        React.createElement('span', {
          style: {
            width: 6,
            height: 6,
            borderRadius: 3,
            background: st.color,
            animation: shownState === 'recording' ? 'dsh-vb-pulse 1s ease-in-out infinite' : undefined
          }
        }),
        st.text
      )

      const anim = React.createElement(
        'style',
        null,
        '@keyframes dsh-vb-pulse{0%,100%{opacity:1}50%{opacity:.2}}'
      )

      // 语音确认条：几秒后自动发送，也可以取消
      const bar = pending
        ? React.createElement(
            'div',
            {
              style: {
                position: 'fixed',
                bottom: 108,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 9999,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '8px 12px',
                borderRadius: 8,
                background: 'var(--dsw-alias-bg-overlay)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 12,
                whiteSpace: 'nowrap',
                boxShadow: '0 6px 20px rgba(0,0,0,0.18)'
              }
            },
            React.createElement('span', null, '🎤 ' + pending.left + ' 秒后发送'),
            React.createElement('button', { style: btnStyle, onClick: sendNow }, '发送'),
            React.createElement('button', { style: btnStyle, onClick: () => setPending(null) }, '等等')
          )
        : null

      return React.createElement(React.Fragment, null, anim, pill, bar)
    }

    function apply(ctx) {
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-voice-standby',
            order: 100
          },
          VoiceBridge

        )
      )
    }

    // ---- 语音助手面板（右侧栏「语音助手」标签）----
    const PanelReact = require('react')
    const h = PanelReact.createElement

    /** 字典命名空间。 */
    const NS = 'voice-assistant-panel'
    /** 标签实现身份；同时也是正文与标题插槽的 key。 */
    const TAB_ID = 'dsh-voice-standby:panel'
    /** 标签类型；openTab 按它打开。 */
    const TAB_KIND = TAB_ID
    /** 本插件自己的接口前缀（Host 半）。 */
    const API = '/api/voice-standby/panel'
    /** dsh-voice-standby 自己的接口前缀。 */
    const BRIDGE = '/api/voice-standby'
    /** 测试唤醒的监听窗口（秒）。 */
    const PROBE_SECONDS = 12
    /** 状态轮询间隔（毫秒）。 */
    const POLL_MS = 1000
    /** 最近识别记录的轮询间隔（毫秒）。 */
    const TRANSCRIPT_POLL_MS = 3000

    /** 中文文案。 */
    const zh = {
      tabTitle: '语音助手',
      tabGuide: '实时查看并配置 dsh-voice-standby 语音助手',
      statusTitle: '实时状态',
      stateIdle: '已就绪',
      stateFollowup: '直接说',
      stateRecording: '录音中',
      stateThinking: '思考中',
      stateSpeaking: '正在念',
      stateDown: '未运行',
      hintIdle: '喊唤醒词就能说话',
      hintFollowup: '免唤醒窗口里，直接开口就行',
      hintRecording: '正在听你说话，说完停一下就结束',
      hintThinking: '话已经发出去了，等回答',
      hintSpeaking: '念的时候可以喊唤醒词打断',
      hintDown: '语音进程没起来，在下面点「启动」',
      bridgeMissing: '没有找到 dsh-voice-standby 插件',
      latestTitle: '最新识别',
      transcriptTitle: '最近识别',
      transcriptEmpty: '还没有识别记录',
      configTitle: '配置',
      configMissing: '读不到 dsh-voice-standby 的配置',
      wakeLabel: '唤醒词',
      voiceLabel: '音色',
      rateLabel: '语速',
      followupLabel: '免唤醒秒数',
      silenceLabel: '识别延迟',
      confirmLabel: '发送前等待',
      confirmHint: '秒（0=立即发送，越大越容易反悔）',
      sendModeLabel: '语音发送方式',
      sendModeQueue: '排队（等当前这轮跑完）',
      sendModeSteer: '插话（塞进正在跑的那轮）',
      sendModeHint: '插话=打断当前回答，立刻按你的新指令走',
      sessionTargetLabel: '语音发到哪个会话',
      sessionTargetCurrent: '当前窗口（跟着你正在看的那个）',
      sessionTargetHint: '可以指定一个会话，语音就固定发到它那里',
      sessionTargetActive: '现在发到：{id}',
      wakeResponseLabel: '唤醒回应',
      wakeResponsePlaceholder: '留空 = 只响一声「叮」',
      wakeResponseHint: '听到唤醒词后念这句',
      wakeResponseOff: '只响「叮」',
      wakeResponseCustom: '自定义',
      wakeCustomPlaceholder: '自定义',
      maxCharsLabel: '朗读字数上限',
      maxCharsHint: '字（超出就念到这为止并提示看屏幕）',
      previewResponse: '试听回应',
      previewing: '试听中…',
      previewed: '已试听',
      previewFailed: '试听失败',
      save: '保存配置',
      saving: '保存中…',
      restartHint: '保存配置后会自动重启语音进程',
      actionsTitle: '操作',
      start: '启动',
      stop: '停止',
      testWake: '测试唤醒',
      cancelProbe: '取消（{n} 秒）',
      restart: '重启',
      probing: '听着呢…（{n} 秒）',
      probeEmpty: '没听到唤醒词，再试一次',
      probeHeard: '识别到：{text}',
      started: '已启动语音进程',
      stopped: '已停止语音进程',
      saved: '配置已保存，重启语音进程后生效',
      savedRestarted: '配置已保存，语音进程已重启',
      savedNeedRestart: '配置已保存，但自动重启失败，请点「重启」',
      restarted: '语音进程已重启',
      keywordsFailed: '配置已保存，但重新生成 keywords.txt 失败：{detail}',
      readFailed: '读不到 dsh-voice-standby 的配置',
      saveFailed: '保存失败',
      actionFailed: '操作失败',
      seconds: '秒',
      percent: '%',
      modelTitle: '唤醒词模型',
      modelOk: '模型已就位',
      modelMissing: '模型不完整，唤醒功能不可用',
      modelMissingFiles: '缺少：{files}',
      stopSpeakingTip: '正在朗读 —— 点一下就停',
      modelRepair: '修复模型',
      modelRepairing: '修复中…',
      modelRepaired: '模型已补全',
      modelRepairFailed: '修复失败：{detail}',
      modelReasonMissing: '文件不存在',
      modelReasonEmpty: '文件是空的（下载或解压中断了）',
      modelReasonPointer: '这是 git-lfs 指针文件，不是真正的模型',
      modelFoundArchive: '本机找到压缩包，直接解压补全（不联网）',
      modelProgressDownload: '正在从「{source}」下载：{done} / {total}',
      modelProgressExtract: '正在解压…',
      modelProgressDone: '完成',
      modelProgressFailed: '失败',
      modelSourceMirror: 'git 仓库（国内镜像）',
      modelSourceOfficial: 'git 仓库（直连）',
      modelSourceLocal: '本地压缩包',
      modelSourceAuto: '自动'
    }

    /** 英文文案。 */
    const en = {
      tabTitle: 'Voice assistant',
      tabGuide: 'Watch and configure the dsh-voice-standby voice assistant live',
      statusTitle: 'Live status',
      stateIdle: 'Ready',
      stateFollowup: 'Speak now',
      stateRecording: 'Recording',
      stateThinking: 'Thinking',
      stateSpeaking: 'Speaking',
      stateDown: 'Not running',
      hintIdle: 'Say the wake word to talk',
      hintFollowup: 'The follow-up window is open, just speak',
      hintRecording: 'Listening, pause to finish your sentence',
      hintThinking: 'Sent, waiting for the answer',
      hintSpeaking: 'Say the wake word to interrupt',
      hintDown: 'The voice process is down, press Start below',
      bridgeMissing: 'The dsh-voice-standby plugin was not found',
      latestTitle: 'Latest recognition',
      transcriptTitle: 'Recent recognitions',
      transcriptEmpty: 'No recognitions yet',
      configTitle: 'Configuration',
      configMissing: 'Cannot read the dsh-voice-standby configuration',
      wakeLabel: 'Wake word',
      voiceLabel: 'Voice',
      rateLabel: 'Speed',
      followupLabel: 'Follow-up seconds',
      silenceLabel: 'Recognition delay',
      confirmLabel: 'Wait before sending',
      confirmHint: 'sec (0 = send instantly; larger = more time to cancel)',
      sendModeLabel: 'Voice send mode',
      sendModeQueue: 'Queue (wait for the current turn)',
      sendModeSteer: 'Steer (join the running turn)',
      sendModeHint: 'Steer interrupts the current answer and follows your new instruction',
      sessionTargetLabel: 'Voice target session',
      sessionTargetCurrent: 'Current window (follows the one you are viewing)',
      sessionTargetHint: 'Pick one session to pin voice messages to it',
      sessionTargetActive: 'Sending to: {id}',
      wakeResponseLabel: 'Wake response',
      wakeResponsePlaceholder: 'leave empty = just a beep',
      wakeResponseHint: 'spoken when the wake word is heard',
      wakeResponseOff: 'Beep only',
      wakeResponseCustom: 'Custom',
      wakeCustomPlaceholder: 'Custom',
      maxCharsLabel: 'Speech length limit',
      maxCharsHint: 'chars (longer answers are cut here and tell you to read the screen)',
      previewResponse: 'Preview response',
      previewing: 'Playing…',
      previewed: 'Previewed',
      previewFailed: 'Preview failed',
      save: 'Save configuration',
      saving: 'Saving…',
      actionsTitle: 'Actions',
      start: 'Start',
      stop: 'Stop',
      testWake: 'Test wake word',
      cancelProbe: 'Cancel ({n}s)',
      restart: 'Restart',
      savedRestarted: 'Config saved, voice process restarted',
      savedNeedRestart: 'Config saved, but auto-restart failed — click "Restart"',
      restarted: 'Voice process restarted',
      restartHint: 'Saving the config restarts the voice process automatically',
      probing: 'Listening… ({n} s)',
      probeEmpty: 'No wake word heard, try again',
      probeHeard: 'Heard: {text}',
      started: 'Voice process started',
      stopped: 'Voice process stopped',
      saved: 'Configuration saved, restart the voice process to apply it',
      keywordsFailed: 'Configuration saved, but regenerating keywords.txt failed: {detail}',
      readFailed: 'Cannot read the dsh-voice-standby configuration',
      saveFailed: 'Saving failed',
      actionFailed: 'The action failed',
      seconds: 's',
      percent: '%',
      modelTitle: 'Wake-word model',
      modelOk: 'Model is in place',
      modelMissing: 'Model is incomplete — wake-up will not work',
      modelMissingFiles: 'Missing: {files}',
      stopSpeakingTip: 'Reading aloud — click to stop',
      modelRepair: 'Repair model',
      modelRepairing: 'Repairing…',
      modelRepaired: 'Model is complete now',
      modelRepairFailed: 'Repair failed: {detail}',
      modelReasonMissing: 'file is missing',
      modelReasonEmpty: 'file is empty (download or extraction was interrupted)',
      modelReasonPointer: 'this is a git-lfs pointer, not the real model',
      modelFoundArchive: 'Found an archive on this machine — will extract it (no network needed)',
      modelProgressDownload: 'Downloading from "{source}": {done} / {total}',
      modelProgressExtract: 'Extracting…',
      modelProgressDone: 'Done',
      modelProgressFailed: 'Failed',
      modelSourceMirror: 'git repo (CN mirror)',
      modelSourceOfficial: 'git repo (direct)',
      modelSourceLocal: 'Local archive',
      modelSourceAuto: 'Auto'
    }

    /** 按宿主语言 id 汇总的字典，整包交给 ctx.locale.register。 */
    const dicts = { zh, en }

    /** 翻译函数：apply() 里绑到宿主 locale 上，组件渲染前一定已经绑好。 */
    let t = (key) => key

    /** 状态词：与 dsh-voice-standby 的 /status 里的 state 一一对应。 */
    const STATES = {
      idle: { key: 'stateIdle', tone: 'success' },
      followup: { key: 'stateFollowup', tone: 'brand' },
      recording: { key: 'stateRecording', tone: 'error' },
      thinking: { key: 'stateThinking', tone: 'warn' },
      speaking: { key: 'stateSpeaking', tone: 'primary' },
      down: { key: 'stateDown', tone: 'error' }
    }

    /** 主题色板：全部走宿主的 --dsw-alias-* 令牌，跟着明暗主题走。 */
    const TONE = {
      success: 'var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary))',
      warn: 'var(--dsw-alias-state-warn-primary, var(--dsw-alias-brand-primary))',
      error: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
      brand: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))',
      primary: 'var(--dsw-alias-label-primary)'
    }

    /** 版式：跟宿主的面板保持一致的间距与字号。 */
    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '12px 12px 20px',
        minHeight: 0,
        // 右侧栏这个面板高度有限，内容多了要能滚。
        // flex: 1 + minHeight: 0 是关键：不给这两个，flex 子项不会收缩，
        // overflow:auto 也就不会生效。
        flex: '1 1 auto',
        height: '100%',
        maxHeight: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
        boxSizing: 'border-box',
        WebkitOverflowScrolling: 'touch',
        fontSize: '12px',
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base, transparent)'
      },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base))'
      },
      title: {
        margin: 0,
        fontSize: '12px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)'
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      label: { color: 'var(--dsw-alias-label-secondary)', minWidth: 72 },
      hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
      input: {
        flex: '1 1 120px',
        minWidth: 0,
        height: 28,
        padding: '3px 8px',
        borderRadius: 4,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit'
      },
      button: {
        height: 28,
        padding: '3px 12px',
        borderRadius: 4,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-interactive-bg-hover)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        cursor: 'pointer'
      },
      // 禁用态：不用描边区分，直接整体压暗 —— 可点/不可点的区别靠这个就够
      buttonDisabled: { opacity: 0.38, cursor: 'default' },
      chip: {
        height: 24,
        padding: '1px 10px',
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-interactive-bg-hover)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '12px',
        cursor: 'pointer'
      },
      // 选中的那个 chip：跟普通 chip 同底色，靠加粗 + 更深的底区分
      chipActive: {
        height: 24,
        padding: '1px 10px',
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-interactive-bg-active)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '12px',
        fontWeight: 600,
        cursor: 'pointer'
      },
      log: {
        margin: 0,
        maxHeight: 160,
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        fontSize: '11px'
      },
      logLine: { color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' },
      logTime: { color: 'var(--dsw-alias-label-tertiary)', marginRight: 6 },
      noticeOk: { color: 'var(--dsw-alias-state-success-primary)' },
      noticeErr: { color: 'var(--dsw-alias-state-error-primary)' }
    }

    /** 带超时的同源请求。 */
    async function request(path, init, timeoutMs) {
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), timeoutMs || 8000)
      try {
        return await fetch(path, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
          ...init
        })
      } finally {
        window.clearTimeout(timer)
      }
    }

    async function getJson(path) {
      const response = await request(path, undefined)
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return await response.json()
    }

    /** 拼查询串。插件目录只是兜底：Host 自己也能解析到那个插件。 */
    function query(params) {
      const parts = []
      for (const key of Object.keys(params)) {
        const value = params[key]
        if (value === undefined || value === null || value === '') continue
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value))
      }
      return parts.length > 0 ? '?' + parts.join('&') : ''
    }

    /** 语速：'+8%' → 8，'-10%' → -10。 */
    function rateToNumber(rate) {
      const value = Number(String(rate).replace('%', '').trim())
      return Number.isFinite(value) ? value : 0
    }

    /** 语速：8 → '+8%'。 */
    function numberToRate(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return '+0%'
      const rounded = Math.round(number)
      return (rounded >= 0 ? '+' : '') + rounded + '%'
    }

    /** 表单里的一行：标签 + 控件 + 可选后缀。 */
    function field(label, control, suffix) {
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', { style: S.label }, label),
        control,
        suffix || null
      )
    }

    /** 面板主体。 */
    function Panel() {
      const [status, setStatus] = PanelReact.useState(null)
      const [latest, setLatest] = PanelReact.useState(null)
      const [bridgeDir, setBridgeDir] = PanelReact.useState('')
      const [lines, setLines] = PanelReact.useState([])
      const [config, setConfig] = PanelReact.useState(null)
      const [form, setForm] = PanelReact.useState(null)
      const [notice, setNotice] = PanelReact.useState(null)
      const [busy, setBusy] = PanelReact.useState(false)
      // 试听是独立动作：不能占用 busy，否则「保存配置」按钮会显示成「保存中…」
      const [previewing, setPreviewing] = PanelReact.useState(false)
      const [probeActive, setProbeActive] = PanelReact.useState(false)
      const [probeLeft, setProbeLeft] = PanelReact.useState(0)
      const [probeText, setProbeText] = PanelReact.useState('')
      // 唤醒词模型状态：缺文件时面板会显示「修复模型」按钮
      const [modelState, setModelState] = PanelReact.useState(null)
      const [modelBusy, setModelBusy] = PanelReact.useState(false)
      // 会话列表（语音发到哪个会话用）
      const [sessionList, setSessionList] = PanelReact.useState([])
      const [activeSession, setActiveSession] = PanelReact.useState('')
      // 修复时用哪个源：'' = 自动（先本机压缩包，再镜像，最后源头）
      const [modelSource, setModelSource] = PanelReact.useState('')
      // 悬停中的按钮：inline style 没有 :hover，只能用 state 模拟。
      const [hoverKey, setHoverKey] = PanelReact.useState('')
      const probeBase = PanelReact.useRef(0)
      const probeDeadline = PanelReact.useRef(0)

      // 当前选中的预设：命中某个预设就高亮它，否则高亮「自定义」
      // 唤醒回应的四个预设（并排按钮）
      const WAKE_OPTIONS = [
        { key: 'w1', label: '我在', value: '我在' },
        { key: 'w2', label: '老板我在', value: '老板我在' },
        { key: 'w3', label: '在，请讲', value: '在，请讲' },
        { key: 'w4', label: t('wakeResponseOff'), value: '' }
      ]
      /**
       * 当前实际会念的话：
       * 自定义输入框里有字 → 用自定义的；否则用选中的预设。
       * 「在自定义框里打字 = 选了自定义」这个规则就体现在这里。
       */
      const wakeValue = (state) => {
        if (!state) return ''
        if (state.wakeCustom && state.wakeCustom.trim()) return state.wakeCustom.trim()
        return state.wakeResponse || ''
      }
      // 哪个预设高亮：自定义框有字时，一个都不高亮（= 选了自定义）
      const activeWakeKey = !form
        ? ''
        : form.wakeCustom && form.wakeCustom.trim()
          ? ''
          : (WAKE_OPTIONS.find((item) => item.value === form.wakeResponse) || { key: '' }).key

      // 实时状态：读 dsh-voice-standby 自己的两个接口，不经本插件的 Host。
      PanelReact.useEffect(() => {
        let stopped = false
        const tick = async () => {
          try {
            const data = await getJson(BRIDGE + '/status')
            if (!stopped) {
              setStatus(data)
              // dsh-voice-standby 自己知道插件目录在哪；Host 解析不到时用它兜底。
              if (data && data.packageDir) setBridgeDir(String(data.packageDir))
            }
          } catch {
            if (!stopped) setStatus(null)
          }
          try {
            const data = await getJson(BRIDGE + '/latest')
            if (!stopped) setLatest(data)
          } catch {
            if (!stopped) setLatest(null)
          }
        }
        tick()
        const timer = window.setInterval(tick, POLL_MS)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [])

      // 唤醒词模型状态：挂载时查一次，修复中持续轮询进度。
      PanelReact.useEffect(() => {
        let stopped = false
        const tick = async () => {
          try {
            const data = await getJson(API + '/models')
            if (!stopped) setModelState(data)
          } catch {
            if (!stopped) setModelState(null)
          }
        }
        tick()
        // 修复中（modelBusy）时轮询更勤，好让进度条动起来
        const timer = window.setInterval(tick, 1200)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [])

      /**
       * 修复模型：补全缺的文件。
       *
       * Host 那边会先找本机已有的压缩包（有就解压，不联网），
       * 没有才从镜像/源头下载 —— 这里只管传 source 和显示结果。
       */
      const repairModel = async () => {
        setModelBusy(true)
        setNotice(null)
        try {
          const response = await fetch(API + '/models/repair', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: modelSource })
          })
          const data = await response.json()
          if (data && data.state) setModelState(data.state)
          if (!response.ok || !data || data.ok !== true) {
            setNotice({
              tone: 'error',
              text: t('modelRepairFailed').replace('{detail}', (data && data.message) || String(response.status))
            })
          } else {
            setNotice({ tone: 'ok', text: t('modelRepaired') })
          }
        } catch (error) {
          setNotice({
            tone: 'error',
            text: t('modelRepairFailed').replace('{detail}', error && error.message ? error.message : String(error))
          })
        } finally {
          setModelBusy(false)
        }
      }


      // 最近识别记录：插件目录下的 voice/transcript.log。
      PanelReact.useEffect(() => {
        let stopped = false
        const load = async () => {
          try {
            const data = await getJson(
              API + '/transcript' + query({ limit: 40, packageDir: bridgeDir })
            )
            if (stopped || !data) return
            setLines(Array.isArray(data.lines) ? data.lines : [])
          } catch {
            /* 读不到就先空着，下一轮再试 */
          }
        }
        load()
        const timer = window.setInterval(load, TRANSCRIPT_POLL_MS)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [bridgeDir])

      // 配置：读一次，之后由「保存」写回。
      PanelReact.useEffect(() => {
        let stopped = false
        const load = async () => {
          try {
            const data = await getJson(API + '/config' + query({ packageDir: bridgeDir }))
            if (stopped || !data) return
            if (data.ok !== true) {
              setNotice({ kind: 'err', code: 'readFailed', text: '' })
              return
            }
            setConfig(data)
            setNotice(null)
            // 唤醒回应：反推它是哪个预设，不是预设就放自定义框里
            const savedWake = (data.voice && data.voice.wakeResponse) || ''
            const hit = WAKE_OPTIONS.find((item) => item.value === savedWake)
            setForm({
              wakePhrase: (data.wake && data.wake.phrase) || '',
              voice: (data.voice && data.voice.voice) || '',
              rate: rateToNumber((data.voice && data.voice.rate) || ''),
              followupSeconds: Number(
                data.voice && Number.isFinite(Number(data.voice.followupSeconds))
                  ? data.voice.followupSeconds
                  : 25
              ),
              silenceTime: Number(
                data.listen && Number.isFinite(Number(data.listen.silence_time))
                  ? data.listen.silence_time
                  : 2.5
              ),
              confirmSeconds: Number(
                data.confirm && Number.isFinite(Number(data.confirm.seconds))
                  ? data.confirm.seconds
                  : 2
              ),
              // 语音发送方式：排队 / 插话
              sendMode: data.voice && data.voice.sendMode === 'steer' ? 'steer' : 'queue',
              // 语音发到哪个会话：'' = 当前窗口，有值 = 指定会话
              sessionId: (data.voice && data.voice.sessionId) || '',
              wakeResponse: hit ? hit.value : '',
              wakeCustom: hit ? '' : savedWake,
              maxChars: Number(
                data.voice && Number.isFinite(Number(data.voice.maxChars))
                  ? data.voice.maxChars
                  : 600
              )
            })
          } catch {
            if (!stopped) setNotice({ kind: 'err', code: 'readFailed', text: '' })
          }
        }
        load()
        // 会话列表：让用户能把语音绑到指定的会话上
        fetch('/api/voice-standby/session', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!data || !Array.isArray(data.sessions)) return
            setSessionList(data.sessions)
            setActiveSession(String(data.sessionId || ''))
          })
          .catch(() => undefined)
        return () => {
          stopped = true
        }
      }, [bridgeDir])

      // 测试唤醒的监听窗口。
      PanelReact.useEffect(() => {
        if (!probeActive) return undefined
        const timer = window.setInterval(async () => {
          const left = Math.max(0, Math.ceil((probeDeadline.current - Date.now()) / 1000))
          setProbeLeft(left)
          if (left <= 0) {
            setProbeActive(false)
            setProbeText('')
            return
          }
          try {
            const data = await getJson(BRIDGE + '/latest')
            const seq = Number(data && data.seq) || 0
            if (seq > probeBase.current) {
              setProbeText(String((data && data.text) || ''))
              setProbeActive(false)
            }
          } catch {
            /* 下一轮再试 */
          }
        }, 1000)
        return () => window.clearInterval(timer)
      }, [probeActive])

      const save = async () => {
        if (!form) return
        setBusy(true)
        setNotice(null)
        try {
          const response = await request(API + '/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              packageDir: bridgeDir,
              wakePhrase: form.wakePhrase,
              voice: form.voice,
              rate: numberToRate(form.rate),
              followupSeconds: form.followupSeconds,
              silenceTime: form.silenceTime,
              confirmSeconds: form.confirmSeconds,
              sendMode: form.sendMode,
              sessionId: form.sessionId,
              wakeResponse: wakeValue(form),
              maxChars: form.maxChars
            })
          })
          const data = await response.json()
          if (!response.ok || !data || data.ok !== true) {
            setNotice({
              kind: 'err',
              code: 'saveFailed',
              text: (data && data.message) || ''
            })
          } else {
            setNotice({ kind: 'ok', code: data.code || 'saved', text: data.message || '' })
            try {
              const fresh = await getJson(API + '/config')
              if (fresh && fresh.ok === true) setConfig(fresh)
            } catch {
              /* 重新读不到也不影响已保存的事实 */
            }
            // 配置改完不重启不生效，所以直接替用户重启一次。
            try {
              await restart(true)
              setNotice({ kind: 'ok', code: 'savedRestarted', text: '' })
            } catch {
              setNotice({ kind: 'ok', code: 'savedNeedRestart', text: '' })
            }
          }
        } catch {
          setNotice({ kind: 'err', code: 'saveFailed', text: '' })
        } finally {
          setBusy(false)
        }
      }

      const start = async () => {
        setBusy(true)
        setNotice(null)
        try {
          await request(BRIDGE + '/start', { method: 'POST' })
          setNotice({ kind: 'ok', code: 'started', text: '' })
        } catch {
          setNotice({ kind: 'err', code: 'actionFailed', text: '' })
        } finally {
          setBusy(false)
        }
      }

      const stop = async () => {
        setBusy(true)
        setNotice(null)
        try {
          await request(BRIDGE + '/stop', { method: 'POST' })
          setNotice({ kind: 'ok', code: 'stopped', text: '' })
        } catch {
          setNotice({ kind: 'err', code: 'actionFailed', text: '' })
        } finally {
          setBusy(false)
        }
      }

      /**
       * 重启语音进程：先停，等它真的退出，再起。
       * 改完配置不重启是不生效的（唤醒词、语速、延迟都在进程启动时读），
       * 所以保存配置后会自动调这个。
       */
      const restart = async (silent) => {
        try {
          await request(BRIDGE + '/stop', { method: 'POST' })
        } catch {
          /* 没在跑就算了，继续起 */
        }
        // 停和起之间要留时间，否则旧进程还没退出，新进程抢不到麦克风。
        await new Promise((resolve) => window.setTimeout(resolve, 2000))
        await request(BRIDGE + '/start', { method: 'POST' })
        // 起来之后给它一点时间把状态标记写好，界面上的状态点才会变绿。
        await new Promise((resolve) => window.setTimeout(resolve, 1500))
        if (!silent) {
          setNotice({ kind: 'ok', code: 'restarted', text: '' })
        }
      }

      const cancelProbe = () => {
        setProbeActive(false)
        setProbeText('')
        setProbeLeft(0)
      }

      /**
       * 按钮样式：**所有可点的按钮统一成同一种外观**，
       * 只有「可点 / 不可点」这一个区别（不可点 = 整体压暗）。
       * 之前分了普通和强调两种，停止/重启和测试唤醒/保存配置看起来不一样。
       */
      const btnStyle = (key, options) => {
        const opts = options || {}
        if (opts.disabled) return { ...S.button, ...S.buttonDisabled }
        if (hoverKey === key) {
          return { ...S.button, background: 'var(--dsw-alias-interactive-bg-active)' }
        }
        return S.button
      }
      const hoverProps = (key) => ({
        onMouseEnter: () => setHoverKey(key),
        onMouseLeave: () => setHoverKey((cur) => (cur === key ? '' : cur))
      })

      const testWake = async () => {
        setBusy(true)
        try {
          // 进程没在跑就先把它叫起来，否则没人监听唤醒词。
          try {
            const current = await getJson(BRIDGE + '/status')
            if (!current || current.listening !== true) {
              await request(BRIDGE + '/start', { method: 'POST' })
              await new Promise((resolve) => window.setTimeout(resolve, 1500))
            }
          } catch {
            /* 状态读不到就直接开窗口 */
          }
          let base = 0
          try {
            const current = await getJson(BRIDGE + '/latest')
            base = Number(current && current.seq) || 0
          } catch {
            base = 0
          }
          probeBase.current = base
          probeDeadline.current = Date.now() + PROBE_SECONDS * 1000
          setProbeText('')
          setProbeLeft(PROBE_SECONDS)
          setProbeActive(true)
        } finally {
          setBusy(false)
        }
      }

      /** 面板里的「正在念」也能点 —— 点一下就停。 */
      const stopSpeakingHere = () => {
        request(API + '/stop-speak', { method: 'POST' }).catch(() => undefined)
      }

      const previewResponse = async () => {
        setPreviewing(true)
        try {
          const response = await request(API + '/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // 传当前表单里的值 —— 不用先保存就能试听
            body: JSON.stringify({ packageDir: bridgeDir, wakeResponse: wakeValue(form) })
          })
          const data = await response.json()
          if (!response.ok || !data || data.ok !== true) {
            setNotice({
              kind: 'err',
              code: 'previewFailed',
              text: (data && data.message) || ''
            })
          } else {
            setNotice({ kind: 'ok', code: 'previewed', text: '' })
          }
        } catch (error) {
          setNotice({ kind: 'err', code: 'previewFailed', text: String(error && error.message) })
        } finally {
          setPreviewing(false)
        }
      }
      const state = (status && status.state) || (latest && latest.state) || 'down'
      const info = STATES[state] || STATES.down
      const connected = status !== null
      const listening = Boolean(status && status.listening)
      const latestText = latest && latest.text ? String(latest.text) : ''
      const voices =
        config && Array.isArray(config.voices) && config.voices.length > 0
          ? config.voices
          : [{ id: form && form.voice ? form.voice : '', label: '' }]

      return h(
        'div',
        { style: S.root },
        // ① 实时状态
        h(
          'section',
          { style: S.card },
          h('h3', { style: S.title }, t('statusTitle')),
          h(
            'div',
            { style: S.row },
            h('span', {
              'aria-hidden': true,
              style: {
                width: 8,
                height: 8,
                borderRadius: 4,
                flex: 'none',
                background: TONE[info.tone],
                animation:
                  state === 'recording' ? 'dsh-vap-pulse 1s ease-in-out infinite' : undefined
              }
            }),
            h(
              'span',
              {
                // 正在朗读时这一行可以点 —— 点一下就停，别把剩下的念完。
                title: state === 'speaking' ? t('stopSpeakingTip') : undefined,
                style: {
                  color: TONE[info.tone],
                  fontWeight: 600,
                  cursor: state === 'speaking' ? 'pointer' : undefined,
                  textDecoration: state === 'speaking' ? 'underline dotted' : undefined
                },
                onClick: state === 'speaking' ? stopSpeakingHere : undefined
              },
              t(info.key)
            ),
            h('span', { style: S.hint }, t('hint' + info.key.slice(4)))
          ),
          !connected ? h('div', { style: S.hint }, t('bridgeMissing')) : null,
          status && status.error
            ? h('div', { style: { color: TONE.error } }, String(status.error))
            : null
        ),
        // 唤醒词模型：不完整时显示「修复模型」按钮
        modelState && !modelState.present
          ? h(
              'section',
              { style: S.card },
              h('h3', { style: S.title }, t('modelTitle')),
              h('div', { style: { color: TONE.error } }, t('modelMissing')),
              modelState.missing && modelState.missing.length
                ? h(
                    'div',
                    { style: S.hint },
                    t('modelMissingFiles').replace('{files}', modelState.missing.join('、'))
                  )
                : null,
              // 每个文件缺的原因不一样（不存在 / 空文件 / lfs 指针）
              modelState.reasons
                ? h(
                    'div',
                    { style: S.hint },
                    Object.keys(modelState.reasons)
                      .map((name) => {
                        const reason = modelState.reasons[name]
                        const label =
                          reason === 'empty'
                            ? t('modelReasonEmpty')
                            : reason === 'pointer'
                              ? t('modelReasonPointer')
                              : t('modelReasonMissing')
                        return name + '（' + label + '）'
                      })
                      .join('；')
                  )
                : null,
              modelState.archive
                ? h('div', { style: { color: TONE.success } }, t('modelFoundArchive'))
                : null,
              // 下载进度：正在下就显示已下/总量
              modelState.progress && modelState.progress.status === 'downloading'
                ? h(
                    'div',
                    { style: { marginTop: 6, color: TONE.brand } },
                    t('modelProgressDownload')
                      .replace('{source}', modelState.progress.label || '')
                      .replace('{done}', ((modelState.progress.downloaded || 0) / 1048576).toFixed(1) + ' MB')
                      .replace('{total}', modelState.progress.total
                        ? ((modelState.progress.total) / 1048576).toFixed(1) + ' MB'
                        : '?')
                  )
                : null,
              modelState.progress && modelState.progress.status === 'extracting'
                ? h('div', { style: { marginTop: 6, color: TONE.brand } }, t('modelProgressExtract'))
                : null,
              // 源选择：Host 返回哪些源就显示哪些
              h(
                'div',
                { style: { marginTop: 8 } },
                (modelState.sources && modelState.sources.length > 1
                  ? h(
                      'select',
                      {
                        value: modelSource,
                        disabled: modelBusy,
                        style: { ...S.input, marginRight: 8 },
                        onChange: (event) => setModelSource(event.target.value)
                      },
                      h('option', { value: '' }, t('modelSourceAuto')),
                      modelState.sources.map((source) =>
                        h(
                          'option',
                          { key: source.id, value: source.id },
                          source.kind === 'local' ? t('modelSourceLocal') : source.label
                        )
                      )
                    )
                  : null),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: modelBusy,
                    style: btnStyle('model-repair', { disabled: modelBusy }),
                    onClick: repairModel
                  },
                  modelBusy ? t('modelRepairing') : t('modelRepair')
                )
              )
            )
          : null,
        // 最新识别
        latestText
          ? h(
              'section',
              { style: S.card },
              h('h3', { style: S.title }, t('latestTitle')),
              h('div', { style: S.logLine }, latestText)
            )
          : null,
        // ② 最近识别记录
        h(
          'section',
          { style: S.card },
          h('h3', { style: S.title }, t('transcriptTitle')),
          lines.length === 0
            ? h('div', { style: S.hint }, t('transcriptEmpty'))
            : h(
                'div',
                { style: S.log },
                lines
                  .slice()
                  .reverse()
                  .map((line, index) => {
                    const parts = String(line).split(/\s+/, 3)
                    const time = parts.length > 0 ? parts[0] : ''
                    const rest = parts.length > 2 ? parts.slice(2).join(' ') : ''
                    return h(
                      'div',
                      { key: index, style: S.logLine },
                      h('span', { style: S.logTime }, time),
                      rest
                    )
                  })
              )
        ),
        // ③ 配置
        h(
          'section',
          { style: S.card },
          h('h3', { style: S.title }, t('configTitle')),
          !form
            ? h('div', { style: S.hint }, t('configMissing'))
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                field(
                  t('wakeLabel'),
                  h('input', {
                    style: S.input,
                    value: form.wakePhrase,
                    onChange: (event) => setForm({ ...form, wakePhrase: event.target.value })
                  })
                ),
                field(
                  t('voiceLabel'),
                  h(
                    'select',
                    {
                      style: S.input,
                      value: form.voice,
                      onChange: (event) => setForm({ ...form, voice: event.target.value })
                    },
                    voices.map((voice) =>
                      h(
                        'option',
                        { key: voice.id, value: voice.id },
                        voice.label ? voice.label + '（' + voice.id + '）' : voice.id
                      )
                    )
                  )
                ),
                field(
                  t('rateLabel'),
                  h('input', {
                    style: S.input,
                    type: 'number',
                    min: -90,
                    max: 100,
                    step: 1,
                    value: form.rate,
                    onChange: (event) => setForm({ ...form, rate: Number(event.target.value) })
                  }),
                  h('span', { style: S.hint }, t('percent'))
                ),
                field(
                  t('followupLabel'),
                  h('input', {
                    style: S.input,
                    type: 'number',
                    min: 0,
                    max: 120,
                    step: 1,
                    value: form.followupSeconds,
                    onChange: (event) =>
                      setForm({ ...form, followupSeconds: Number(event.target.value) })
                  }),
                  h('span', { style: S.hint }, t('seconds'))
                ),
                field(
                  t('silenceLabel'),
                  h('input', {
                    style: S.input,
                    type: 'number',
                    min: 0.3,
                    max: 10,
                    step: 0.1,
                    value: form.silenceTime,
                    onChange: (event) => setForm({ ...form, silenceTime: Number(event.target.value) })
                  }),
                  h('span', { style: S.hint }, t('seconds'))
                ),
                field(
                  t('confirmLabel'),
                  h('input', {
                    style: S.input,
                    type: 'number',
                    min: 0,
                    max: 60,
                    step: 1,
                    value: form.confirmSeconds,
                    onChange: (event) =>
                      setForm({ ...form, confirmSeconds: Number(event.target.value) })
                  }),
                  h('span', { style: S.hint }, t('confirmHint'))
                ),
                field(
                  t('sendModeLabel'),
                  h(
                    'select',
                    {
                      style: S.input,
                      value: form.sendMode,
                      onChange: (event) => setForm({ ...form, sendMode: event.target.value })
                    },
                    h('option', { value: 'queue' }, t('sendModeQueue')),
                    h('option', { value: 'steer' }, t('sendModeSteer'))
                  ),
                  h('span', { style: S.hint }, t('sendModeHint'))
                ),
                field(
                  t('sessionTargetLabel'),
                  h(
                    'select',
                    {
                      style: S.input,
                      value: form.sessionId || '',
                      onChange: (event) =>
                        setForm({ ...form, sessionId: event.target.value })
                    },
                    h('option', { value: '' }, t('sessionTargetCurrent')),
                    sessionList.map((item) =>
                      h(
                        'option',
                        { key: item.id, value: item.id },
                        String(item.id).replace(/^session-/, '').slice(0, 12)
                      )
                    )
                  ),
                  h('span', { style: S.hint }, t('sessionTargetHint'))
                ),
                activeSession
                  ? h(
                      'div',
                      { style: S.hint },
                      t('sessionTargetActive').replace('{id}', activeSession)
                    )
                  : null,
                field(
                  t('wakeResponseLabel'),
                  // 四个预设并排，后面直接跟一个自定义输入框 —— 全在这一行里。
                  h(
                    'div',
                    {
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        flexWrap: 'wrap',
                        flex: '1 1 auto',
                        minWidth: 0
                      }
                    },
                    ...WAKE_OPTIONS.map((item) =>
                      h(
                        'button',
                        {
                          type: 'button',
                          style:
                            activeWakeKey === item.key
                              ? S.chipActive
                              : hoverKey === item.key
                                ? { ...S.chip, background: 'var(--dsw-alias-interactive-bg-active)' }
                                : S.chip,
                          onClick: () => {
                            // 选了预设：自定义输入框清空
                            setForm({ ...form, wakeResponse: item.value, wakeCustom: '' })
                          },
                          ...hoverProps(item.key)
                        },
                        item.label
                      )
                    ),
                    h('input', {
                      style: {
                        flex: '1 1 90px',
                        minWidth: 70,
                        height: 24,
                        padding: '1px 8px',
                        borderRadius: 12,
                        border: '1px solid var(--dsw-alias-border-l2)',
                        background: 'var(--dsw-alias-bg-base)',
                        color: 'var(--dsw-alias-label-primary)',
                        font: 'inherit',
                        fontSize: '12px'
                      },
                      type: 'text',
                      maxLength: 40,
                      value: form.wakeCustom,
                      placeholder: t('wakeCustomPlaceholder'),
                      onChange: (event) =>
                        // 在这里打字就等于选了「自定义」
                        setForm({ ...form, wakeCustom: event.target.value })
                    }),
                    // 试听就跟在自定义输入框后面
                    h(
                      'button',
                      {
                        type: 'button',
                        style: btnStyle('preview', { disabled: busy || previewing }),
                        disabled: busy || previewing,
                        onClick: previewResponse,
                        ...hoverProps('preview')
                      },
                      previewing ? t('previewing') : t('previewResponse')
                    )
                  ),
                  h('span', { style: S.hint }, t('wakeResponseHint'))
                ),
                field(
                  t('maxCharsLabel'),
                  h('input', {
                    style: S.input,
                    type: 'number',
                    min: 50,
                    max: 5000,
                    step: 50,
                    value: form.maxChars,
                    onChange: (event) => setForm({ ...form, maxChars: Number(event.target.value) })
                  }),
                  h('span', { style: S.hint }, t('maxCharsHint'))
                ),
                h(
                  'div',
                  { style: S.row },
                  h(
                    'button',
                    {
                      type: 'button',
                      style: btnStyle('save', { disabled: busy }),
                      disabled: busy,
                      onClick: save,
                      ...hoverProps('save')
                    },
                    busy ? t('saving') : t('save')
                  ),
                  h('span', { style: S.hint }, t('restartHint'))
                )
              )
        ),
        // ④ 操作
        h(
          'section',
          { style: S.card },
          h('h3', { style: S.title }, t('actionsTitle')),
          h(
            'div',
            { style: S.row },
            h(
              'button',
              {
                type: 'button',
                style: btnStyle('start', { disabled: busy || listening }),
                disabled: busy || listening,
                onClick: start,
                ...hoverProps('start')
              },
              t('start')
            ),
            h(
              'button',
              {
                type: 'button',
                style: btnStyle('stop', { disabled: busy || !listening }),
                disabled: busy || !listening,
                onClick: stop,
                ...hoverProps('stop')
              },
              t('stop')
            ),
            h(
              'button',
              {
                type: 'button',
                // 能点的时候给高亮样式，禁用时才变灰。
                // 之前写反了 —— 样式永远是禁用版，看着像按不动。
                style: btnStyle('probe', { disabled: busy }),
                disabled: busy,
                onClick: probeActive ? cancelProbe : testWake,
                ...hoverProps('probe')
              },
              probeActive
                ? t('cancelProbe').replace('{n}', String(probeLeft))
                : t('testWake')
            ),
            h(
              'button',
              {
                type: 'button',
                style: btnStyle('restart', { disabled: busy || probeActive }),
                disabled: busy || probeActive,
                onClick: async () => {
                  setBusy(true)
                  setNotice(null)
                  try {
                    await restart(false)
                  } catch {
                    setNotice({ kind: 'err', code: 'actionFailed', text: '' })
                  } finally {
                    setBusy(false)
                  }
                },
                ...hoverProps('restart')
              },
              t('restart')
            )
          ),
          probeActive
            ? h('div', { style: S.hint }, t('probing').replace('{n}', String(probeLeft)))
            : null,
          !probeActive && probeText
            ? h('div', { style: S.noticeOk }, t('probeHeard').replace('{text}', probeText))
            : null,
          notice
            ? h(
                'div',
                { style: notice.kind === 'ok' ? S.noticeOk : S.noticeErr },
                noticeText(notice)
              )
            : null
        ),
        h('style', null, '@keyframes dsh-vap-pulse{0%,100%{opacity:1}50%{opacity:.25}}')
      )
    }

    /** 提示文案：能翻的翻，翻不了的用后端给的原话。 */
    function noticeText(notice) {
      if (notice.kind === 'err') {
        const key =
          notice.code === 'readFailed' ||
          notice.code === 'saveFailed' ||
          notice.code === 'actionFailed'
            ? notice.code
            : 'actionFailed'
        return notice.text !== '' ? t(key) + '：' + notice.text : t(key)
      }
      if (notice.code === 'keywordsFailed') {
        return t('keywordsFailed').replace('{detail}', notice.text)
      }
      return t(notice.code)
    }

    /** 指南页上的图标。 */
    function MicIcon() {
      return h(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          'aria-hidden': true
        },
        h('rect', { x: 9, y: 3, width: 6, height: 11, rx: 3 }),
        h('path', { d: 'M5 11a7 7 0 0 0 14 0' }),
        h('path', { d: 'M12 18v3' })
      )
    }

    /** 标签页标题。 */
    function PanelTitle() {
      return h('span', null, t('tabTitle'))
    }

    /** 把本插件从右侧栏摘掉：只关掉 kind 正好是本插件的那些标签。 */
    function closeOwnTabs(right) {
      if (!right) return
      try {
        const open =
          right.openTabs && typeof right.openTabs.getSnapshot === 'function'
            ? right.openTabs.getSnapshot()
            : []
        for (const row of open || []) {
          if (!row || row.kind !== TAB_KIND) continue
          try {
            if (typeof right.closeIn === 'function') right.closeIn(row.sessionId, row.tabId)
            else if (typeof right.close === 'function') right.close(row.tabId)
          } catch {
            /* 关不掉就算了，不能牵连别的标签 */
          }
        }
      } catch {
        /* 读不到标签表就什么都不做 */
      }
    }

    /**
     * 挂载面板。
     * 标签类型、正文与标题都注册成这个插件自己的 id，卸载时只摘自己那一份。
     */
    function applyPanel(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dicts), 'voice-assistant-panel: locale')
      t = ctx.locale.bind(NS)

      let stopAutoOpen = null
      let rightRef = null
      let release = null

      ctx.effect(() => {
        const seat = ctx.inject(['sidebarRightTabs', 'sidebarRight'], (injected) => {
          const tabs = injected.get('sidebarRightTabs')
          const right = injected.get('sidebarRight')
          if (!tabs || typeof tabs.register !== 'function') {
            console.warn('[voice-assistant-panel] 右侧栏不可用：没有 sidebarRightTabs 服务')
            return () => {}
          }
          rightRef = right || null

          let released = false
          const disposeType = tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('tabTitle'),
            guide: [
              {
                id: TAB_KIND,
                order: 300,
                title: () => t('tabTitle'),
                description: () => t('tabGuide'),
                icon: MicIcon
              }
            ]
          })
          const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, order: 100 }, Panel)
          )
          const disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab.title', key: TAB_ID, order: 100 },
              PanelTitle
            )
          )
          const releaseRegistrations = () => {
            if (released) return
            released = true
            try {
              disposeBody()
            } catch {
              /* 已经释放过就算了 */
            }
            try {
              disposeTitle()
            } catch {
              /* 同上 */
            }
            try {
              disposeType()
            } catch {
              /* 同上 */
            }
          }
          release = releaseRegistrations

          // 标签类型注册好了，才谈得上打开它：先看看屏幕上有没有会话。
          let opened = false
          const openOnce = () => {
            if (opened || !right) return
            const sessionId =
              right.mounted && typeof right.mounted.getSnapshot === 'function'
                ? right.mounted.getSnapshot()
                : undefined
            if (!sessionId) return
            const open =
              right.openTabs && typeof right.openTabs.getSnapshot === 'function'
                ? right.openTabs.getSnapshot()
                : []
            if ((open || []).some((row) => row && row.kind === TAB_KIND)) {
              opened = true
              return
            }
            opened = true
            try {
              right.openTab(TAB_KIND)
            } catch {
              /* 没有会话面板就算了，用户可以从指南里手动打开 */
            }
          }
          if (right && right.mounted && typeof right.mounted.subscribe === 'function') {
            const unsubscribe = right.mounted.subscribe(openOnce)
            stopAutoOpen = () => {
              try {
                unsubscribe()
              } catch {
                /* 忽略 */
              }
            }
          }
          openOnce()

          return releaseRegistrations
        })

        return () => {
          if (stopAutoOpen) {
            try {
              stopAutoOpen()
            } catch {
              /* 忽略 */
            }
            stopAutoOpen = null
          }
          closeOwnTabs(rightRef)
          rightRef = null
          if (release) {
            release()
            release = null
          }
          if (seat && typeof seat.dispose === 'function') seat.dispose()
        }
      }, 'voice-assistant-panel: sidebar tab')
    }

    // 状态点（对话输入框左侧）与右侧栏面板一起挂载
    function applyAll(ctx) {
      apply(ctx)
      applyPanel(ctx)
    }

    // 'remote.session' 给插话发送用：
    //   ctx.remote.session.prompt({ mode: 'steer' | 'queue', ... })
    module.exports = {
      apply: applyAll,
      inject: ['slots', 'locale']
    }
    return module.exports
  }
})
