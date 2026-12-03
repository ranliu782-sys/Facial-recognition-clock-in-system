/*
 * 活体检测引擎（浏览器端采集）
 * ------------------------------------------------------------------
 * 职责：采集证据，不做最终判定。是否通过由服务端 verify.js 判定。
 * 防攻击设计：
 *   1) 随机动作序列（服务端下发，顺序不可预知）→ 防预录视频
 *   2) 画面微动能量 → 防静态照片/截图
 *   3) 动作限时 → 防慢速摆拍
 *   4) 立体结构（透视一致性）→ 防平面照片
 *   5) 成像清晰度 / 翻拍屏幕风险 → 辅助风险分
 *   6) 过程关键帧留证 → 支持人工复核
 */
(function (global) {
  'use strict';

  const MODEL_URL = '/js/models';
  let modelsReady = null;

  function loadModels() {
    if (modelsReady) return modelsReady;
    modelsReady = (async () => {
      const fa = global.faceapi;
      if (!fa) throw new Error('人脸库加载失败');
      await Promise.all([
        fa.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        fa.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        fa.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      ]);
      return true;
    })();
    return modelsReady;
  }

  const STEP_META = {
    blink: { text: '请眨一下眼睛', hint: '正常眨眼即可', arrow: null },
    mouth: { text: '请张开嘴巴', hint: '张开保持一下即可', arrow: null },
    turn_left: { text: '请把头转向箭头方向', hint: '幅度大一些，保持约半秒', arrow: 'left' },
    turn_right: { text: '请把头转向箭头方向', hint: '幅度大一些，保持约半秒', arrow: 'right' },
    nod: { text: '请点点头', hint: '下巴向下点一下', arrow: 'down' },
    approach: { text: '请向屏幕靠近一点', hint: '让脸部在画面中变大', arrow: 'near' },
  };

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function eyeAspect(eye) {
    // eye: 6 个点 [左角, 上1, 上2, 右角, 下1, 下2]
    return (dist(eye[1], eye[5]) + dist(eye[2], eye[4])) / (2 * dist(eye[0], eye[3]) || 1);
  }

  function mouthAspect(mouth) {
    // mouth: 20 点，前 12 外唇，后 8 内唇；[12]=左角 [16]=右角 [14]=上中 [18]=下中
    const v = dist(mouth[14], mouth[18]);
    const h = dist(mouth[12], mouth[16]) || 1;
    return v / h;
  }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * p)))];
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  class LivenessEngine {
    constructor(opt) {
      this.video = opt.video;
      this.seq = opt.seq || [];
      this.onStep = opt.onStep || function () {};
      this.onHint = opt.onHint || function () {};
      this.onProgress = opt.onProgress || function () {};
      this.onMetrics = opt.onMetrics || function () {};
      this.debug = !!opt.debug;
      this.maxStepMs = opt.maxStepMs || 40000;
      this.stepMs = opt.stepMs || 3000; // 到达该时长后允许判定（给用户反应时间）
      this._stop = false;
      this._frames = [];
      this._thumbCanvas = document.createElement('canvas');
      this._thumbCtx = this._thumbCanvas.getContext('2d');
      this._motionCanvas = document.createElement('canvas');
      this._motionCanvas.width = 48;
      this._motionCanvas.height = 36;
      this._motionCtx = this._motionCanvas.getContext('2d', { willReadFrequently: true });
      this._prevGray = null;
      this._roiCanvas = document.createElement('canvas');
      this._roiCtx = this._roiCanvas.getContext('2d', { willReadFrequently: true });
      // inputSize 320 → 224：单帧耗时约降一半，帧率翻倍。
      // 眨眼只持续 100~150ms，帧率不够就会整帧错过闭眼瞬间。
      this.detectorOptions = new global.faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.35 });
    }

    stop() {
      this._stop = true;
    }

    /** 采集当前帧的人脸特征（用于比对，调用一次即可） */
    async captureDescriptor() {
      const fa = global.faceapi;
      const res = await fa
        .detectSingleFace(this.video, this.detectorOptions)
        .withFaceLandmarks()
        .withFaceDescriptor();
      if (!res) return null;
      return Array.from(res.descriptor);
    }

    /**
     * 连拍多帧取特征。单帧容易受表情/角度/轻微模糊影响导致比对不过，
     * 采 3 帧交给服务端取最优，识别通过率明显提升。
     */
    async captureDescriptors(n, gapMs) {
      const count = n || 3;
      const gap = gapMs == null ? 160 : gapMs;
      const fa = global.faceapi;
      const out = [];
      for (let i = 0; i < count; i++) {
        const res = await fa
          .detectSingleFace(this.video, this.detectorOptions)
          .withFaceLandmarks()
          .withFaceDescriptor();
        if (res) out.push(Array.from(res.descriptor));
        if (i < count - 1) await new Promise((r) => setTimeout(r, gap));
      }
      return out;
    }

    captureThumb() {
      const v = this.video;
      const w = 320;
      const h = Math.round((v.videoHeight / v.videoWidth) * w);
      this._thumbCanvas.width = w;
      this._thumbCanvas.height = h;
      this._thumbCtx.drawImage(v, 0, 0, w, h);
      return this._thumbCanvas.toDataURL('image/jpeg', 0.72);
    }

    /** 画面微动：降采样灰度帧差 */
    _motion() {
      const c = this._motionCtx;
      c.drawImage(this.video, 0, 0, 48, 36);
      const d = c.getImageData(0, 0, 48, 36).data;
      const gray = new Float32Array(48 * 36);
      for (let i = 0, j = 0; i < d.length; i += 4, j++) {
        gray[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      }
      let m = 0;
      if (this._prevGray) {
        let s = 0;
        for (let i = 0; i < gray.length; i++) s += Math.abs(gray[i] - this._prevGray[i]);
        m = s / gray.length / 255;
      }
      this._prevGray = gray;
      return m;
    }

    /** 人脸区域成像分析：清晰度 + 翻拍屏幕风险 */
    _roiAnalysis(box) {
      const v = this.video;
      const sx = clamp(box.x, 0, v.videoWidth - 1);
      const sy = clamp(box.y, 0, v.videoHeight - 1);
      const sw = clamp(box.width, 8, v.videoWidth - sx);
      const sh = clamp(box.height, 8, v.videoHeight - sy);
      const W = Math.min(160, Math.round(sw));
      const H = Math.max(8, Math.round((sh / sw) * W));

      this._roiCanvas.width = W;
      this._roiCanvas.height = H;
      this._roiCtx.drawImage(v, sx, sy, sw, sh, 0, 0, W, H);
      const px = this._roiCtx.getImageData(0, 0, W, H).data;

      const g = new Float32Array(W * H);
      let sat = 0;
      for (let i = 0, j = 0; i < px.length; i += 4, j++) {
        const val = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        g[j] = val;
        if (val > 250 || val < 5) sat++;
      }

      // 拉普拉斯方差 → 清晰度
      let sum = 0, sum2 = 0, n = 0;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = y * W + x;
          const lap = g[i - W] + g[i + W] + g[i - 1] + g[i + 1] - 4 * g[i];
          sum += lap;
          sum2 += lap * lap;
          n++;
        }
      }
      const mean = n ? sum / n : 0;
      const variance = n ? Math.max(0, sum2 / n - mean * mean) : 0;

      // 翻拍屏幕风险：行方向高频的周期性 + 过曝/死黑像素比例
      let peak = 0;
      const rows = [];
      for (let y = 0; y < H; y++) {
        const row = new Float32Array(W - 1);
        let s = 0;
        for (let x = 0; x < W - 1; x++) {
          row[x] = g[y * W + x + 1] - g[y * W + x];
          s += row[x];
        }
        const m = s / (W - 1);
        for (let x = 0; x < W - 1; x++) row[x] -= m; // 去趋势
        rows.push(row);
      }
      // 取若干行做自相关，找 lag 2..8 的周期峰
      for (let k = 0; k < rows.length; k += Math.max(1, Math.floor(rows.length / 12))) {
        const row = rows[k];
        let e0 = 0;
        for (let x = 0; x < row.length; x++) e0 += row[x] * row[x];
        if (e0 < 1e-6) continue;
        let localMax = 0;
        for (let lag = 2; lag <= 8; lag++) {
          let s = 0;
          for (let x = 0; x + lag < row.length; x++) s += row[x] * row[x + lag];
          localMax = Math.max(localMax, s / e0);
        }
        peak = Math.max(peak, localMax);
      }

      const satRatio = sat / (W * H);
      const screenRisk = clamp(0.65 * clamp(peak * 1.6, 0, 1) + 0.35 * clamp(satRatio * 3, 0, 1), 0, 1);

      return { sharpness: variance, screenRisk, width: W };
    }

    async detect() {
      const fa = global.faceapi;
      const res = await fa.detectSingleFace(this.video, this.detectorOptions).withFaceLandmarks();
      if (!res) return null;
      const p = res.landmarks.positions;
      const box = res.detection.box;
      const vw = this.video.videoWidth || 640;
      const vh = this.video.videoHeight || 480;

      const leftEye = res.landmarks.getLeftEye();
      const rightEye = res.landmarks.getRightEye();
      const mouth = res.landmarks.getMouth();

      const ear = (eyeAspect(leftEye) + eyeAspect(rightEye)) / 2;
      const mar = mouthAspect(mouth);

      const jawL = p[0];
      const jawR = p[16];
      const nose = p[30];
      const halfW = (jawR.x - jawL.x) / 2 || 1;
      const yaw = (nose.x - (jawL.x + jawR.x) / 2) / halfW;

      const eyeMidY = (p[36].y + p[45].y) / 2;
      const chinY = p[8].y;
      const pitch = (nose.y - eyeMidY) / (chinY - eyeMidY || 1);

      const faceRatio = box.width / vw;

      // 透视一致性：脸越大（越近）时，鼻-下巴/眼距 的比例应发生微小但可测的变化
      const eyeDist = dist(p[36], p[45]) || 1;
      const noseToChin = dist(p[30], p[8]);
      const persp = noseToChin / eyeDist;

      return { box, ear, mar, yaw, pitch, faceRatio, persp, vw, vh };
    }

    /**
     * 执行完整活体流程，返回证据对象
     */
    async run() {
      await loadModels();
      const t0 = performance.now();
      const steps = [];
      const motionSamples = [];
      const sharpSamples = [];
      const screenSamples = [];
      const perspSamples = [];
      let ratioMin = 1;
      let ratioMax = 0;
      let noFaceSince = null;
      let lastMetricsAt = 0;
      // 帧率统计：低帧率是眨眼漏检的主因，调试时可以直接看到
      let fpsFrames = 0;
      let fpsT0 = performance.now();
      let fps = 0;

      // 校准阶段：采集 12 帧静息数据，建立 EAR / MAR / pitch 基线
      const calEar = [];
      const calPitch = [];
      let calibrationDone = false;
      const calDeadline = t0 + 6000;

      this.onHint('请正视屏幕，保持自然表情');

      while (!calibrationDone) {
        if (this._stop) throw new Error('已取消');
        if (performance.now() > calDeadline) throw new Error('未能稳定识别到人脸，请调整光线与距离后重试');
        const f = await this.detect();
        if (f) {
          calEar.push(f.ear);
          calPitch.push(f.pitch);
          if (calEar.length >= 12) calibrationDone = true;
        }
        await new Promise((r) => setTimeout(r, 60));
      }

      const earBase = percentile(calEar, 0.8) || 0.28;
      const pitchBase = median(calPitch);
      // 闭眼判据：跌到基线 85% 以下即算（自然眨眼会跌到 30% 以下，
      // 这里放宽是为了兼容帧率低时只抓到「半闭」的那一帧）
      const earClosed = Math.min(earBase * 0.85, 0.27);

      const total = this.seq.length;

      for (let i = 0; i < total; i++) {
        if (this._stop) throw new Error('已取消');
        const type = this.seq[i];
        const meta = STEP_META[type] || { text: type, hint: '', arrow: null };
        this.onStep({ index: i, total, type, text: meta.text, hint: meta.hint, arrow: meta.arrow });

        const stepStart = performance.now();
        let done = false;
        let blinkCount = 0;
        let blinkArmed = false;
        let lateHintShown = false;
        let holdStart = 0;
        let peakValue = 0;
        let approachTarget = 0;
        let missed = 0;

        while (!done) {
          if (this._stop) throw new Error('已取消');
          const now = performance.now();
          const elapsed = now - stepStart;
          if (elapsed > this.maxStepMs) {
            throw new Error(`「${meta.text}」超时未完成，请重试`);
          }
          this.onProgress(elapsed / this.maxStepMs);

          const f = await this.detect();
          if (!f) {
            missed++;
            noFaceSince = noFaceSince || now;
            if (now - noFaceSince > 4000) throw new Error('人脸离开了画面，请重新开始');
            await new Promise((r) => setTimeout(r, 60));
            continue;
          }
          noFaceSince = null;

          fpsFrames++;
          const fpsEl = performance.now() - fpsT0;
          if (fpsEl > 1000) {
            fps = Math.round((fpsFrames * 1000) / fpsEl);
            fpsFrames = 0;
            fpsT0 = performance.now();
          }

          // 全局指标累积
          ratioMin = Math.min(ratioMin, f.faceRatio);
          ratioMax = Math.max(ratioMax, f.faceRatio);
          // 调试输出：页面带 ?debug=1 时实时显示各项数值，便于判断是哪一项没过
          if (this.debug) {
            this.onMetrics({
              step: type,
              ear: f.ear,
              earBase,
              earThr: type === 'blink' ? Math.min(earBase * 0.85, 0.27) : earClosed,
              mar: f.mar,
              yaw: f.yaw,
              pitch: f.pitch,
              ratio: f.faceRatio,
              fps: fps,
            });
          }
          if (now - lastMetricsAt > 120) {
            lastMetricsAt = now;
            const m = this._motion();
            if (m > 0) motionSamples.push(m);
            const roi = this._roiAnalysis(f.box);
            sharpSamples.push(roi.sharpness);
            screenSamples.push(roi.screenRisk);
            perspSamples.push({ r: f.faceRatio, p: f.persp });
          }

          // 动作判定（阈值按真机实测放宽，保证正常操作能过）
          if (type === 'blink') {
            // 超过 6 秒还没检测到，进一步放宽并提示用力闭眼
            const late = elapsed > 6000;
            const thr = late ? Math.min(earBase * 0.94, 0.30) : earClosed;
            if (late && !lateHintShown) {
              lateHintShown = true;
              this.onHint('没检测到，请把眼睛完整闭一下再睁开');
            }
            // 抓到一次「闭眼」就算通过——静态照片做不到
            if (elapsed > 120 && !blinkArmed && f.ear < thr) {
              blinkArmed = true;
              blinkCount = 1;
              peakValue = 1;
              this.onHint('检测到眨眼');
              done = true;
            }
          } else if (type === 'mouth') {
            peakValue = Math.max(peakValue, f.mar);
            if (f.mar > 0.30) {
              holdStart = holdStart || now;
              if (now - holdStart > 70) done = true;
            } else holdStart = 0;
          } else if (type === 'turn_left' || type === 'turn_right') {
            peakValue = Math.max(peakValue, Math.abs(f.yaw));
            if (Math.abs(f.yaw) > 0.24) {
              holdStart = holdStart || now;
              if (now - holdStart > 100) done = true;
            } else holdStart = 0;
          } else if (type === 'nod') {
            const d = Math.abs(f.pitch - pitchBase);
            peakValue = Math.max(peakValue, d);
            if (d > 0.06) {
              holdStart = holdStart || now;
              if (now - holdStart > 70) done = true;
            } else holdStart = 0;
          } else if (type === 'approach') {
            approachTarget = Math.min(0.75, Math.max(0.22, ratioMax * 1.15));
            if (f.faceRatio >= approachTarget || f.faceRatio >= 0.45) done = true;
            peakValue = Math.max(peakValue, f.faceRatio);
          }
        }

        const ms = performance.now() - stepStart;
        steps.push({ type, passed: true, ms, peak: peakValue });
        if (this._frames.length < 4) this._frames.push(this.captureThumb());
        this.onHint('很好，继续下一步');
      }

      // 立体结构评分：只有在「脸的大小确实变化过」时才判定，
      // 没变化属于没有证据，给中性分，不能当成平面照片处理
      let depthScore = 0.6;
      if (perspSamples.length > 8) {
        const rs = perspSamples.map((s) => s.r);
        const ps = perspSamples.map((s) => s.p);
        const rMinS = Math.min.apply(null, rs);
        const rMaxS = Math.max.apply(null, rs);
        const span = (rMaxS - rMinS) / (rMaxS || 1);
        if (span > 0.03) {
          const pMin = Math.min.apply(null, ps);
          const pMax = Math.max.apply(null, ps);
          const pRel = (pMax - pMin) / (pMin || 1);
          // 真实 3D：尺寸变化时透视比例会跟着变；平面照片只会等比缩放，比例几乎不动
          const ratio3d = pRel / span;
          depthScore = clamp(0.35 + ratio3d * 0.9, 0, 1);
        }
      }

      // 收尾：再抓一帧
      if (this._frames.length < 4) this._frames.push(this.captureThumb());

      return {
        seq: this.seq.slice(),
        steps,
        frames: this._frames,
        durationMs: performance.now() - t0,
        metrics: {
          motionEnergy: median(motionSamples),
          sharpness: percentile(sharpSamples, 0.35),
          screenRisk: median(screenSamples),
          depthScore,
          faceRatioMin: ratioMin,
          faceRatioMax: ratioMax,
          framesAnalyzed: motionSamples.length,
          earBase: Number(earBase.toFixed(3)),
        },
      };
    }
  }

  global.LivenessEngine = LivenessEngine;
  global.LivenessModels = { loadModels, STEP_META };
})(window);
