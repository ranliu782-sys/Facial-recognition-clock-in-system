'use strict';

/** 欧氏距离（face-api 128 维描述子比对标准） */
function faceDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    s += d * d;
  }
  return Math.sqrt(s);
}

/** 前端可能上传单帧或多帧特征，统一取最接近的一帧 */
function bestDistance(input, target) {
  const list = Array.isArray(input) && Array.isArray(input[0]) ? input : [input];
  let best = Infinity;
  for (const d of list) {
    if (Array.isArray(d) && d.length === 128) best = Math.min(best, faceDistance(d, target));
  }
  return best;
}

const STEP_LABEL = {
  blink: '眨眼',
  mouth: '张嘴',
  turn_left: '头转向左',
  turn_right: '头转向右',
  nod: '点头',
  approach: '靠近屏幕',
};

/**
 * 服务端复核活体证据。
 * 原则：前端只负责采集，是否通过由服务端按规则判定；
 * 题目序列以服务端下发记录为准，前端自报的序列一律不采信。
 */
function verifyLiveness({ evidence, session, cfg, now }) {
  const checks = [];
  const push = (key, label, ok, detail, soft) =>
    checks.push({ key, label, ok, detail, soft: !!soft });
  const th = cfg.thresholds;

  if (!evidence || typeof evidence !== 'object') {
    push('live_payload', '活体数据', false, '未收到活体检测数据');
    return { ok: false, checks, seqMatched: false };
  }

  // 1) 挑战序列必须与服务端下发的一致（防止前端自行编造简单题目）
  const expected = (session && session.seq) || [];
  const got = Array.isArray(evidence.seq) ? evidence.seq : [];
  const seqMatched = expected.length > 0 && expected.join('|') === got.join('|');
  push(
    'live_seq',
    '随机指令一致',
    seqMatched,
    seqMatched ? expected.map((s) => STEP_LABEL[s] || s).join(' → ') : '指令序列与服务器下发的不一致'
  );

  // 2) 每一步都必须真的完成，且耗时符合人体反应
  const steps = Array.isArray(evidence.steps) ? evidence.steps : [];
  const byType = new Map();
  for (const s of steps) byType.set(s.type, s);
  let stepsOk = expected.length > 0;
  const stepDetails = [];
  for (const type of expected) {
    const s = byType.get(type);
    const passed = !!(s && s.passed === true);
    const ms = s ? Number(s.ms) : 0;
    const timingOk = ms >= 150 && ms <= 60000;
    if (!passed || !timingOk) stepsOk = false;
    stepDetails.push(
      `${STEP_LABEL[type] || type}: ${passed ? (timingOk ? '通过 ' + Math.round(ms) + 'ms' : '耗时异常 ' + Math.round(ms) + 'ms') : '未完成'}`
    );
  }
  push('live_steps', '动作完成度', stepsOk, stepDetails.join('；') || '无动作记录');

  // 3) 总耗时：太快说明是脚本伪造，太慢说明是在慢慢摆拍照片
  const dur = Number(evidence.durationMs);
  const durOk = Number.isFinite(dur) && dur >= 2000 && dur <= 240000;
  push('live_duration', '检测时长', durOk, Number.isFinite(dur) ? `${(dur / 1000).toFixed(1)} 秒` : '无时长数据');

  // 4) 画面微动能量：静态照片/截图几乎没有帧间变化，这是防空照片的硬指标
  const motion = Number(evidence.metrics && evidence.metrics.motionEnergy);
  const motionOk = Number.isFinite(motion) && motion >= th.minMotion;
  push(
    'live_motion',
    '画面微动（防静态照片）',
    motionOk,
    Number.isFinite(motion) ? `微动能量 ${motion.toFixed(5)}（下限 ${th.minMotion}）` : '无微动数据'
  );

  // 5) 成像清晰度：太模糊基本是翻拍或遮挡
  const sharp = Number(evidence.metrics && evidence.metrics.sharpness);
  const sharpOk = Number.isFinite(sharp) && sharp >= th.minSharpness;
  push(
    'live_sharp',
    '成像清晰度',
    sharpOk,
    Number.isFinite(sharp) ? `清晰度 ${sharp.toFixed(1)}（下限 ${th.minSharpness}）` : '无清晰度数据'
  );

  // 6) 人脸占比：太小看不清、太大疑似贴脸翻拍
  const rMin = Number(evidence.metrics && evidence.metrics.faceRatioMin);
  const rMax = Number(evidence.metrics && evidence.metrics.faceRatioMax);
  const sizeOk =
    Number.isFinite(rMin) && Number.isFinite(rMax) && rMax >= th.minFaceRatio && rMax <= th.maxFaceRatio;
  push(
    'live_size',
    '人脸尺寸',
    sizeOk,
    Number.isFinite(rMin) ? `占画面 ${(rMin * 100).toFixed(0)}% ~ ${(rMax * 100).toFixed(0)}%` : '无人脸尺寸数据'
  );

  // 7) 3D 视差一致性：平面照片转头时不符合真实头部的透视变化
  const depth = Number(evidence.metrics && evidence.metrics.depthScore);
  const depthOk = Number.isFinite(depth) && depth >= th.minDepthScore;
  push(
    'live_depth',
    '立体结构（防平面照片）',
    depthOk,
    Number.isFinite(depth) ? `3D 一致性 ${depth.toFixed(2)}（下限 ${th.minDepthScore}）` : '无视差数据'
  );

  // 8) 翻拍屏幕风险：摩尔纹/像素网格，只做风险提示，不单独拦人
  const screen = Number(evidence.metrics && evidence.metrics.screenRisk);
  const screenOk = !Number.isFinite(screen) || screen <= th.maxScreenRisk;
  push(
    'live_screen',
    '翻拍屏幕风险',
    screenOk,
    Number.isFinite(screen) ? `风险指数 ${screen.toFixed(2)}（上限 ${th.maxScreenRisk}）` : '无风险数据',
    true
  );

  // 9) 活体帧留证，便于后续人工核查
  const frames = Array.isArray(evidence.frames) ? evidence.frames : [];
  push('live_frames', '过程留证', frames.length >= 2, `已留存 ${frames.length} 张关键帧`);

  // 只有硬指标（非 soft）全部通过才算通过
  const ok = checks.filter((c) => !c.soft).every((c) => c.ok);
  return { ok, checks, seqMatched };
}

/** 1:1 比对：确认是本人，防代打卡 */
function matchOwner(descriptor, employee, cfg) {
  const d = bestDistance(descriptor, employee.descriptor);
  if (!Number.isFinite(d)) {
    return { ok: false, distance: Infinity, check: { key: 'face_match', label: '人脸比对', ok: false, detail: '未收到人脸特征' } };
  }
  const ok = d <= cfg.thresholds.matchDistance;
  return {
    ok,
    distance: d,
    check: {
      key: 'face_match',
      label: '人脸比对',
      ok,
      detail: ok
        ? `与「${employee.name}」登记人脸的差异 ${d.toFixed(3)}（阈值 ${cfg.thresholds.matchDistance}）`
        : `与登记人脸不匹配，差异 ${d.toFixed(3)} 超过阈值 ${cfg.thresholds.matchDistance}`,
    },
  };
}

/** 1:N 识别：不输入工号时自动认人 */
function identify(input, employees, cfg) {
  const th = cfg.thresholds;
  const ranked = employees
    .map((e) => ({ employee: e, distance: bestDistance(input, e.descriptor) }))
    .filter((x) => Number.isFinite(x.distance))
    .sort((a, b) => a.distance - b.distance);
  const best = ranked[0];
  const second = ranked[1];
  if (!best) return { employee: null, ranked: [] };
  const confident = best.distance <= th.identifyDistance && (!second || second.distance - best.distance >= 0.04);
  return { employee: confident ? best.employee : null, ranked: ranked.slice(0, 3) };
}

module.exports = { faceDistance, bestDistance, verifyLiveness, matchOwner, identify, STEP_LABEL };
