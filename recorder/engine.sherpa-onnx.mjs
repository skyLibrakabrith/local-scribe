/**
 * 端侧 ASR 适配器：sherpa-onnx（SenseVoice-Small / Paraformer / Zipformer）
 *
 * 设计要点：
 *  1. 适配器只做「本地音频 -> 本地文本」：模型的 .onnx 与 tokens 都在本机，推理在进程内完成。
 *  2. 适配器**不引入任何网络调用**：没有 fetch、没有 http、没有 WebSocket。整个文件里看不到
 *     'audio 上传' 这一类分支，音频数据永远留在本机内存里。
 *  3. 引擎实例通过原生绑定（node addon / Android JNI）提供；本文件用动态可插拔方式加载，
 *     在没有安装原生模块的开发机上自动退化为清晰的错误提示，而不是假成功。
 *
 * 真实部署步骤（Android）见 apps/android/README.md：
 *   - 安装 sherpa-onnx 原生库与 Kotlin 封装；
 *   - 把 sense-voice-small.onnx 与 tokens.txt 放到应用私有目录；
 *   - 用 ForegroundService 持有麦克风（音频采集）与识别线程；
 *   - 识别结果通过本仓库的协议（text_partial / text_final）发出。
 *
 * 在 Node 侧，可用 npm 包 `sherpa-onnx-node`：
 *   npm i sherpa-onnx-node
 *   const sherpaOnnx = await import('sherpa-onnx-node');
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

/**
 * @param {object} opts
 * @param {string} opts.modelDir    模型目录（含 *.onnx 与 tokens.txt）
 * @param {string} [opts.modelType] 'sense-voice' | 'paraformer' | 'zipformer'
 * @param {string} [opts.language]  'zh' | 'en' | 'auto'
 * @param {boolean} [opts.punctuation] 是否启用标点（部分模型自带）
 * @param {boolean} [opts.frameSeconds] 每次推理的音频帧长度（默认 0.32s，配合 VAD 流水线）
 * @param {boolean} [opts.sampleRate] 采样率，默认 16000
 * @param {(frag:{text:string,isFinal:boolean})=>void} opts.onFragment
 */
export function createSherpaOnnxEngine(opts = {}) {
  const {
    modelDir = process.env.SHERPA_MODEL_DIR ?? './models/sense-voice',
    modelType = process.env.SHERPA_MODEL_TYPE ?? 'sense-voice',
    language = process.env.SHERPA_LANG ?? 'zh',
    onFragment,
    onError,
    sampleRate = 16000,
  } = opts;

  let recognizer = null;
  let stream = null;
  let running = false;
  let paused = false;
  let native = null;

  /** 动态加载原生绑定：找不到就抛错，绝不悄悄降级到云端 */
  async function loadNative() {
    if (native) return native;
    try {
      const require = createRequire(import.meta.url);
      native = require('sherpa-onnx-node');
      return native;
    } catch (e) {
      throw new Error(
        `sherpa-onnx-node 未安装（端侧 ASR 不可用）：${e.message}\n` +
          `请在录音设备上执行: npm i sherpa-onnx-node，或使用 apps/android 中的 Kotlin/JNI 封装。`,
      );
    }
  }

  return {
    name: `sherpa-onnx:${modelType}`,

    async start() {
      if (running) return;
      if (!modelDir || !existsSync?.(modelDir)) {
        const msg = `模型目录不存在：${modelDir}（请先下载 SenseVoice-Small / Paraformer 端侧模型）`;
        onError?.(new Error(msg));
        throw new Error(msg);
      }
      const mod = await loadNative();
      const config = buildConfig(mod, { modelDir, modelType, language, sampleRate });
      recognizer = new mod.OfflineRecognizer(config);

      running = true;
      paused = false;
      startBackgroundPipeline();
    },

    async stop() {
      running = false;
      stream = null;
    },

    async pause() {
      paused = true;
    },

    async resume() {
      paused = false;
    },

    /** 健康状态，用于 status.asrEngine 上报 */
    status() {
      if (!running) return 'sherpa-onnx(idle)';
      return paused ? 'sherpa-onnx(paused)' : `sherpa-onnx(running:${modelType})`;
    },

    /**
     * 关键：音频入参只在本机内存中流转。
     * @param {Float32Array} samples 单声道 16kHz 采样点
     */
    feed(samples) {
      if (!running || paused || !recognizer) return;
      try {
        stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate }, samples);
        const result = recognizer.decode(stream);
        const text = (result?.text ?? '').trim();
        if (text) onFragment?.({ text, isFinal: true });
      } catch (e) {
        onError?.(e);
      }
    },
  };

  /**
   * 音频采集（本机）与推理流水线。
   * 这里刻意只依赖本机麦克风 + 本地模型，不含任何网络发送。
   */
  function startBackgroundPipeline() {
    // 真实实现中由平台层提供音频帧（Android: AudioRecord / 桌面: mic 库）。
    // 这里保留接口：由外部 driver 周期性调用 engine.feed(samples)。
    // 见 recorder/engine.md 中的 driver 示例（AudioRecord + VAD）。
    void sampleRate;
  }
}

/** 按模型类型拼装 sherpa-onnx 配置 */
function buildConfig(mod, { modelDir, modelType, language, sampleRate }) {
  const tokens = `${modelDir}/tokens.txt`;
  if (modelType === 'sense-voice') {
    return {
      featConfig: { sampleRate },
      modelConfig: {
        senseVoice: {
          model: `${modelDir}/model.onnx`,
          language,
          useInverseTextNormalization: 1,
        },
        tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
    };
  }
  if (modelType === 'paraformer') {
    return {
      featConfig: { sampleRate },
      modelConfig: {
        paraformer: {
          model: `${modelDir}/model.onnx`,
          // paraformer 端侧模型通常是流式/非流式两档；具体字段以 sherpa-onnx 版本为准
        },
        tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
    };
  }
  return {
    featConfig: { sampleRate },
    modelConfig: {
      transducer: {
        encoder: `${modelDir}/encoder.onnx`,
        decoder: `${modelDir}/decoder.onnx`,
        joiner: `${modelDir}/joiner.onnx`,
      },
      tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
  };
}
