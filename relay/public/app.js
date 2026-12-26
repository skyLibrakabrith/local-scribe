/* LocalScribe 前端通用模块：连接、状态、文本渲染。零依赖。 */

export const ROLE = { RECORDER: 'recorder', CONTROLLER: 'controller', VIEWER: 'viewer' };

export function $(sel, root = document) {
  return root.querySelector(sel);
}
export function $$(sel, root = document) {
  return [...root.querySelectorAll(sel)];
}

export function toast(message, kind = 'info') {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.toggle('error', kind === 'error');
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

export function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function wsUrl(params) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const q = new URLSearchParams(params).toString();
  return `${proto}//${location.host}/ws?${q}`;
}

/**
 * 带自动重连的 WebSocket 封装。
 * onMessage 收到服务端消息；onOpen / onClose 由上层维护界面状态。
 */
export function connect({ room, role, device, token, onMessage, onOpen, onClose, onStatus }) {
  let ws = null;
  let retry = 0;
  let stopped = false;
  let reconnectTimer = null;

  function setStatus(s, detail) {
    onStatus?.(s, detail);
  }

  function open() {
    if (stopped) return;
    const params = { room, role };
    if (device) params.device = device;
    if (token) params.token = token;
    setStatus('connecting');
    ws = new WebSocket(wsUrl(params));

    ws.onopen = () => {
      retry = 0;
      setStatus('open');
      onOpen?.();
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      onMessage?.(msg);
    };
    ws.onclose = (ev) => {
      ws = null;
      setStatus('closed', ev.code);
      onClose?.(ev);
      if (stopped) return;
      // 指数退避重连，上限 5 秒
      const delay = Math.min(500 * 2 ** Math.min(retry, 4), 5000);
      retry += 1;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(open, delay);
      setStatus('reconnecting');
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    };
  }

  open();

  return {
    send(obj) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
        return true;
      }
      return false;
    },
    close() {
      stopped = true;
      clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    },
    get ready() {
      return Boolean(ws && ws.readyState === WebSocket.OPEN);
    },
  };
}

/**
 * 文本流水线：按 sessionId -> segmentId -> seq 组织，支持乱序与去重、重连补齐。
 */
export class TranscriptStore {
  constructor() {
    /** sessionId -> { sessionId, segments: Map<segmentId, Map<seq, frag>>, order: string[] } */
    this.sessions = new Map();
    this.lastSeq = 0;
    this.total = 0;
  }

  reset() {
    this.sessions.clear();
    this.lastSeq = 0;
    this.total = 0;
  }

  /**
   * @param {{sessionId:string, segmentId:string, seq:number, text:string, timestamp:number, isFinal:boolean}} frag
   * @returns {{added:boolean, replaced:boolean}}
   */
  upsert(frag) {
    if (!frag.sessionId || !frag.segmentId || !Number.isInteger(frag.seq)) {
      return { added: false, replaced: false };
    }
    let s = this.sessions.get(frag.sessionId);
    if (!s) {
      s = { sessionId: frag.sessionId, segments: new Map(), order: [] };
      this.sessions.set(frag.sessionId, s);
    }
    let seg = s.segments.get(frag.segmentId);
    if (!seg) {
      seg = new Map();
      s.segments.set(frag.segmentId, seg);
      s.order.push(frag.segmentId);
    }
    const prev = seg.get(frag.seq);
    seg.set(frag.seq, frag);
    if (!prev) this.total += 1;
    this.lastSeq = Math.max(this.lastSeq, frag.seq);
    return { added: !prev, replaced: Boolean(prev) };
  }

  /** 返回按时间顺序排列的分段视图 */
  view() {
    const out = [];
    for (const s of this.sessions.values()) {
      out.push({
        sessionId: s.sessionId,
        segments: s.order.map((segId) => ({
          segmentId: segId,
          fragments: [...s.segments.get(segId).values()].sort((a, b) => a.seq - b.seq),
        })),
      });
    }
    return out;
  }
}

/** 渲染文本到容器（带自动滚动控制） */
export function renderTranscript(container, store, { activeSegmentId = null, highlight = '' } = {}) {
  const data = store.view();
  if (data.length === 0) {
    container.innerHTML = '<div class="empty">等待转写文本…（音频只在录音设备本地处理）</div>';
    return;
  }
  const parts = [];
  for (const s of data) {
    for (const seg of s.segments) {
      const isActive = seg.segmentId === activeSegmentId;
      parts.push(`<div class="segment${isActive ? ' active' : ''}">`);
      parts.push(`<div class="segment-label">${escapeHtml(seg.segmentId)}${isActive ? ' · 当前片段' : ''}</div>`);
      for (const f of seg.fragments) {
        const cls = f.isFinal ? 'final' : 'partial';
        parts.push(`<p class="frag ${cls}" data-seq="${f.seq}">${decorate(f.text, highlight)}</p>`);
      }
      parts.push('</div>');
    }
  }
  container.innerHTML = parts.join('');
}

function decorate(text, highlight) {
  let html = escapeHtml(text);
  if (highlight) {
    const safe = escapeHtml(highlight);
    try {
      html = html.replace(new RegExp(safe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`);
    } catch {
      /* ignore */
    }
  }
  return html;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 导出为 Markdown / TXT 文本内容 */
export function exportText(store, format = 'md', roomCode = '') {
  const data = store.view();
  const lines = [];
  if (format === 'md') {
    lines.push('# LocalScribe 转写文本', '', `- 房间码：\`${roomCode}\``, `- 导出时间：${new Date().toISOString()}`, '');
    for (const s of data) {
      lines.push(`## 会话 \`${s.sessionId}\``, '');
      for (const seg of s.segments) {
        lines.push(`### 片段 \`${seg.segmentId}\``, '');
        for (const f of seg.fragments) {
          lines.push(`- \`#${f.seq}\` [${fmtTime(f.timestamp)}]${f.isFinal ? '' : ' (临时)'} ${f.text}`);
        }
        lines.push('');
      }
    }
  } else {
    lines.push(`LocalScribe 转写文本  room=${roomCode}  exported=${new Date().toISOString()}`);
    for (const s of data) {
      for (const seg of s.segments) {
        lines.push('', `--- segment ${seg.segmentId} (session ${s.sessionId}) ---`);
        for (const f of seg.fragments) {
          lines.push(`[${fmtTime(f.timestamp)}] #${f.seq}${f.isFinal ? '' : ' ~'} ${f.text}`);
        }
      }
    }
  }
  return lines.join('\n');
}

export function download(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制到剪贴板');
  }
}

/** 从 URL 参数 / localStorage 里解析房间与角色 */
export function resolveParams() {
  const sp = new URLSearchParams(location.search);
  let room = sp.get('room') ?? localStorage.getItem('localscribe.room') ?? '';
  let role = sp.get('role') ?? localStorage.getItem('localscribe.role') ?? ROLE.VIEWER;
  const token = sp.get('token') ?? sessionStorage.getItem('localscribe.token') ?? '';
  const device = sp.get('device') ?? localStorage.getItem('localscribe.device') ?? '';
  if (room) localStorage.setItem('localscribe.room', room);
  if (role) localStorage.setItem('localscribe.role', role);
  return { room, role, token, device };
}

/** 生成唯一控制指令 ID */
export function controlId() {
  const rnd = Math.random().toString(36).slice(2, 10);
  return `ctl_${Date.now().toString(36)}${rnd}`;
}
