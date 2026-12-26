/**
 * 录音端客户端（录音设备上运行的进程）。
 *
 * 职责边界（硬约束）：
 *  - 只向上游发送 text_partial / text_final / recorder_state / control_ack / heartbeat；
 *  - 音频只在本机内存里交给 ASR 引擎，本文件没有任何上传音频的代码路径；
 *  - 控制指令走 control_ack 回执，超时未回执由中继服务报 recorder_no_response。
 */
import { createMockAsr } from '../shared/mock-asr.mjs';
import { ROLE, CLIENT_MSG, SERVER_MSG, CONTROL_ACTIONS } from '../shared/protocol.mjs';

/**
 * @param {object} opts
 * @param {string} opts.wsUrl           如 ws://100.64.0.1:8787/ws
 * @param {string} opts.roomId
 * @param {object} [opts.engine]        本地 ASR 引擎（见 engine.sherpa-onnx.mjs / mock-asr.mjs）
 * @param {boolean} [opts.autoStart]
 * @param {boolean} [opts.requireLocalConfirm] 远程控制需本地确认（默认 true）
 * @param {(msg:object)=>void} [opts.onLocalConfirm]  本地确认回调，返回 true 才执行
 * @param {(state:string)=>void} [opts.onStateChange]
 * @param {(frag:object)=>void} [opts.onText]
 * @param {number} [opts.heartbeatMs]
 */
export function createRecorderClient(opts = {}) {
  const {
    wsUrl,
    roomId,
    engine: providedEngine,
    requireLocalConfirm = false,
    onLocalConfirm,
    onStateChange,
    onText,
    heartbeatMs = 10_000,
    autoStart = false,
    device = 'recorder-node',
  } = opts;

  let ws = null;
  let connecting = false;
  let closedByUser = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;

  let state = 'idle';
  let sessionId = null;
  let segmentId = null;
  let seq = 0;            // 本次 segment 的起始 seq（同一个 session 内只增不减）
  let seqPerSegment = 0;  // 当前 segment 内已发出的片段数
  let engine = providedEngine ?? null;
  let engineStarted = false;
  let lastError = null;

  /** 引擎创建（默认 mock；真实设备请传入 sherpa 引擎） */
  /**
   * 引擎就绪：外部传入的引擎（sherpa/mock）需要我们自己挂上 onFragment 回调，
   * 否则识别结果没有出口。
   */
  function ensureEngine() {
    if (!engine) {
      engine = createMockAsr({});
    }
    engine.onFragment = ({ text, isFinal }) => emitText(text, isFinal);
    engine.onError = (err) => {
      lastError = String(err?.message ?? err);
      setState('error');
    };
    return engine;
  }

  /* ---------------- 连接管理 ---------------- */

  function connect() {
    if (connecting || closedByUser) return;
    connecting = true;
    ws = new WebSocket(wsUrl);

    ws.addEventListener('open', () => {
      connecting = false;
      // 断线重连后必须向中继服务上报当前状态与 sessionId
      wireState();
      reportState();
      sendStatus();
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleServerMessage(msg);
    });

    ws.addEventListener('close', () => {
      connecting = false;
      if (closedByUser) return;
      if (state === 'recording' || state === 'paused') setState('reconnecting');
      reconnectTimer = setTimeout(connect, 1500);
    });

    ws.addEventListener('error', () => {
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    });
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function wireState() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      send({ type: CLIENT_MSG.HEARTBEAT, timestamp: Date.now() });
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  /* ---------------- 状态机 ---------------- */

  function setState(next) {
    state = next;
    onStateChange?.(state);
  }

  function reportState() {
    send({
      type: CLIENT_MSG.RECORDER_STATE,
      recorderState: state,
      sessionId,
      segmentId,
      lastSeq: seq,
      asrEngine: engine?.status?.() ?? null,
      timestamp: Date.now(),
    });
  }

  function sendStatus() {
    send({
      type: CLIENT_MSG.STATUS,
      recorderOnline: true,
      recorderState: state,
      asrEngine: engine?.status?.() ?? null,
      lastUpdate: Date.now(),
    });
  }

  function emitText(text, isFinal) {
    if (!text || !sessionId || !segmentId) return;
    seqPerSegment += 1;
    seq += 1;
    const frag = {
      type: isFinal ? CLIENT_MSG.TEXT_FINAL : CLIENT_MSG.TEXT_PARTIAL,
      sessionId,
      segmentId,
      seq,
      text,
      timestamp: Date.now(),
      isFinal,
    };
    send(frag);
    onText?.(frag);
  }

  /* ---------------- 录制动作 ---------------- */

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.newSession] 强制新会话
   * @param {string} [opts.requestedSessionId] 控制端指定的会话（续录时用于落到同一会话）
   */
  async function startRecording({ newSession = false, requestedSessionId = null } = {}) {
    if (state === 'recording' || state === 'paused') return { accepted: false, reason: 'already_recording' };
    // 续录语义：控制端带了 sessionId 且与当前会话一致（或本机尚未建立会话）时，沿用该会话
    const reuse = !newSession && requestedSessionId && (!sessionId || requestedSessionId === sessionId);
    if (reuse) {
      sessionId = requestedSessionId;
    } else if (!sessionId || newSession || (requestedSessionId && requestedSessionId !== sessionId)) {
      sessionId = `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      seq = 0; // 新会话：seq 从 0 重新开始
    }
    // 同一会话续录：新建 segmentId，但 seq 接着往下递增，历史文本不回退
    segmentId = `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    seqPerSegment = 0;
    try {
      const e = ensureEngine();
      if (!engineStarted) {
        await e.start();
        engineStarted = true;
      } else {
        await e.resume?.();
      }
    } catch (err) {
      lastError = String(err?.message ?? err);
      setState('error');
      reportState();
      return { accepted: false, reason: `engine_error:${lastError}` };
    }
    setState('recording');
    reportState();
    return { accepted: true };
  }

  async function pauseRecording() {
    if (state !== 'recording') return { accepted: false, reason: 'not_recording' };
    await engine?.pause?.();
    setState('paused');
    reportState();
    return { accepted: true };
  }

  async function resumeRecording() {
    if (state !== 'paused') return { accepted: false, reason: 'not_paused' };
    await engine?.resume?.();
    setState('recording');
    reportState();
    return { accepted: true };
  }

  async function stopRecording() {
    if (state !== 'recording' && state !== 'paused') return { accepted: false, reason: 'not_recording' };
    await engine?.stop?.();
    engineStarted = false;
    setState('stopped');
    reportState();
    return { accepted: true };
  }

  /* ---------------- 控制指令处理 ---------------- */

  async function handleServerMessage(msg) {
    if (msg.type === SERVER_MSG.CONTROL) {
      const action = msg.action;
      if (requireLocalConfirm && onLocalConfirm) {
        const ok = await onLocalConfirm(msg);
        if (!ok) {
          send({
            type: CLIENT_MSG.CONTROL_ACK,
            controlId: msg.controlId,
            accepted: false,
            reason: 'rejected_by_recorder',
            recorderState: state,
            sessionId,
            segmentId,
          });
          return;
        }
      }
      let result;
      if (action === 'start') result = await startRecording({ requestedSessionId: msg.sessionId ?? null });
      else if (action === 'pause') result = await pauseRecording();
      else if (action === 'resume') result = await resumeRecording();
      else if (action === 'stop') result = await stopRecording();
      else result = { accepted: false, reason: 'unknown_action' };

      send({
        type: CLIENT_MSG.CONTROL_ACK,
        controlId: msg.controlId,
        accepted: result.accepted,
        reason: result.reason ?? null,
        recorderState: state,
        sessionId,
        segmentId,
      });
      return;
    }
    if (msg.type === SERVER_MSG.ERROR) {
      lastError = msg.message ?? msg.code;
    }
  }

  return {
    connect,
    close() {
      closedByUser = true;
      clearTimeout(reconnectTimer);
      clearInterval(heartbeatTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    },
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    /** 手动喂文本（真实引擎通过 engine.onFragment 调用 emitText；测试可直接用） */
    emitText,
    reportState,
    get state() {
      return state;
    },
    get sessionId() {
      return sessionId;
    },
    get segmentId() {
      return segmentId;
    },
    get seq() {
      return seq;
    },
    get lastError() {
      return lastError;
    },
    get role() {
      return ROLE.RECORDER;
    },
    get ready() {
      return Boolean(ws && ws.readyState === WebSocket.OPEN);
    },
  };
}

