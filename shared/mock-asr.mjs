/**
 * 模拟 ASR 引擎（仅供本地联调 / 自动化测试）
 *
 * 它不做真正的语音识别：不读取音频、不产生音频、不传输音频。
 * 只是按固定节奏吐出「假文本片段」，用来验证：
 *   录音端 <-> 中继服务 <-> 查看端 / 控制端 的协议、续录、补发逻辑。
 *
 * 真正的端侧 ASR 见 recorder/engine.sherpa-onnx.mjs 与 apps/android/。
 */

const SENTENCES = [
  '这是一段本地转写测试文本。',
  '音频始终停留在本机，没有任何音频上传。',
  'Tailscale 网络里只流转文本和控制消息。',
  '暂停之后继续，序号会接着往下递增。',
  '结束之后续录会新建片段编号，但会话编号不变。',
  '历史文本不会被覆盖，只会追加。',
  '查看端断线重连后会补齐缺失的片段。',
  '这是一句用来验证实时性的示例语音内容。',
];

/**
 * @param {object} opts
 * @param {(frag:{text:string, isFinal:boolean}) => void} opts.onFragment
 * @param {(err:Error)=>void} [opts.onError]
 * @param {number} [opts.partialCount] 每个句子的临时片段数
 * @param {number} [opts.intervalMs] 片段间隔
 */
export function createMockAsr({
  onFragment,
  onError,
  partialCount = 2,
  intervalMs = 250,
  seed = 0,
} = {}) {
  // 允许调用方在 start 之后替换回调（recorder-client 会挂自己的出口）
  const hooks = { onFragment, onError };
  let timer = null;
  let paused = false;
  let idx = seed;
  let partialStep = 0;
  let running = false;

  function tick() {
    if (!running || paused) return;
    const sentence = SENTENCES[idx % SENTENCES.length];
    if (partialStep < partialCount) {
      const cut = Math.max(1, Math.floor((sentence.length * (partialStep + 1)) / (partialCount + 1)));
      hooks.onFragment?.({ text: sentence.slice(0, cut), isFinal: false });
      partialStep += 1;
    } else {
      hooks.onFragment?.({ text: sentence, isFinal: true });
      partialStep = 0;
      idx += 1;
    }
  }

  return {
    name: 'mock-asr',
    async start() {
      if (running) return;
      running = true;
      paused = false;
      timer = setInterval(() => {
        try {
          tick();
        } catch (e) {
          hooks.onError?.(e);
        }
      }, intervalMs);
      timer.unref?.();
    },
    async stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
    },
    async pause() {
      paused = true;
    },
    async resume() {
      paused = false;
    },
    status() {
      return running ? (paused ? 'mock-asr(paused)' : 'mock-asr(running)') : 'mock-asr(idle)';
    },
    get onFragment() {
      return hooks.onFragment;
    },
    set onFragment(fn) {
      hooks.onFragment = fn;
    },
    get onError() {
      return hooks.onError;
    },
    set onError(fn) {
      hooks.onError = fn;
    },
  };
}
