/* 定位算法验证：漂移过滤、精度上报、时效、采样点辅助判定等 */
'use strict';

// 在浏览器环境里跑 geo.js（它挂到 window）
global.window = global;
Object.defineProperty(global, 'navigator', {
  value: { geolocation: {} },
  configurable: true,
  writable: true,
});
global.isSecureContext = true;
require('../public/js/geo.js');
const { pick, distMeters } = global.GeoLocator;
const geoLib = require('../lib/geo');

const FENCE = { lat: 37.893666, lng: 114.462576, radius: 300 };
const CFG = { requireGeo: true, maxAccuracy: 80, thresholds: { maxSpeedKmh: 200 } };
const near = (base, dLat, dLng) => ({ lat: base.lat + dLat, lng: base.lng + dLng });
const ptsAt = (n, base, dLatStep, dLngStep, accuracy) =>
  Array.from({ length: n }, (_, i) => ({
    lat: base.lat + dLatStep * i,
    lng: base.lng + dLngStep * i,
    accuracy,
  }));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`);
  cond ? pass++ : fail++;
}
function checkDist(name, got, expect, tol) {
  check(name, Math.abs(got - expect) <= tol, `${got.toFixed(1)} 米（期望 ~${expect} ±${tol}）`);
}

console.log('\n【1】典型场景：多数点在工位，2 个 WiFi 漂移点报假精度 ±1~5m');
{
  const samples = [
    { lat: 37.89368, lng: 114.46242, accuracy: 30 },
    { lat: 37.89370, lng: 114.46250, accuracy: 45 },
    { lat: 37.89360, lng: 114.46260, accuracy: 52 },
    { lat: 37.89365, lng: 114.46235, accuracy: 38 },
    { lat: 37.89456, lng: 114.46402, accuracy: 5 },
    { lat: 37.89494, lng: 114.45332, accuracy: 1 },
  ];
  const oldBest = samples.slice().sort((a, b) => a.accuracy - b.accuracy)[0];
  console.log(`  旧算法（按精度排序）→ 距中心 ${distMeters(oldBest, FENCE).toFixed(0)} 米 ❌ 选中漂移点`);
  const picked = pick(samples, 300, [FENCE]);
  checkDist('新算法结果距中心', distMeters(picked, FENCE), 25, 30);
  console.log(`  采样 ${picked.samples} 点，取 ${picked.clusterSize} 点成簇`);
}

console.log('\n【2】全部漂移：所有人都漂到同一处（应判定不在围栏）');
{
  const samples = [
    { lat: 37.894947, lng: 114.453322, accuracy: 5 },
    { lat: 37.894950, lng: 114.453330, accuracy: 8 },
    { lat: 37.894940, lng: 114.453310, accuracy: 12 },
  ];
  const picked = pick(samples, 300, [FENCE]);
  const d = distMeters(picked, FENCE);
  check('判定不在围栏', d > 300, `距中心 ${d.toFixed(0)} 米`);
}

console.log('\n【3】精度为 0 的点应被丢弃');
{
  const picked = pick([{ lat: 37.89368, lng: 114.46242, accuracy: 0 }], 300, [FENCE]);
  check('返回 null', picked === null);
}

console.log('\n【3b】瞬间跳变超 3 公里应标记可疑（软提示，不拦截）');
{
  const samples = [
    { lat: 37.89368, lng: 114.46242, accuracy: 30 },
    { lat: 37.91000, lng: 114.50000, accuracy: 12 },
  ];
  const picked = pick(samples, 300, [FENCE]);
  check('标记为可疑', !!picked.suspect, picked.suspectReason);
  const r = geoLib.verifyGeo({
    geo: { ...picked, timestamp: Date.now() },
    fences: [FENCE], cfg: CFG, lastRecord: null, now: Date.now(),
  });
  check('可疑不拦截打卡', r.ok === true);
}

console.log('\n【4】正常多点：无漂移时结果应贴近真实位置');
{
  const samples = [
    { lat: 37.89368, lng: 114.46242, accuracy: 30 },
    { lat: 37.89370, lng: 114.46250, accuracy: 35 },
    { lat: 37.89367, lng: 114.46255, accuracy: 28 },
    { lat: 37.89366, lng: 114.46258, accuracy: 40 },
  ];
  const picked = pick(samples, 300, [FENCE]);
  checkDist('距中心', distMeters(picked, FENCE), 12, 15);
}

console.log('\n【5】关键修复：漂移簇样本数碾压真实簇时，仍应选围栏内的真实簇');
{
  const real = ptsAt(2, FENCE, 0.00003, 0.00003, 50);   // 中心附近，真实
  const drift = ptsAt(6, FENCE, 0.0045, 0.0048, 5);     // 约 650 米外，假精度
  const picked = pick(real.concat(drift), 80, [FENCE]);
  const d = distMeters(picked, FENCE);
  check('结果在围栏内', d <= 300, `距中心 ${d.toFixed(0)} 米（取 ${picked.clusterSize} 点）`);
}

console.log('\n【6】关键修复：簇内分散时 accuracy 不被离散度人为拉高');
{
  const samples = [
    { lat: 37.893666, lng: 114.462576, accuracy: 40 },
    { lat: 37.893670, lng: 114.462580, accuracy: 42 },
    { lat: 37.893666, lng: 114.463400, accuracy: 38 }, // 约 78 米外
  ];
  const picked = pick(samples, 80, [FENCE]);
  check('上报精度不超过配置上限', picked.accuracy <= 45, `±${picked.accuracy} 米，簇内离散 ±${picked.spread} 米`);
}

console.log('\n【7】关键修复：定位采集 3 分钟后提交仍应通过时效校验');
{
  const now = Date.now();
  const samplePoints = ptsAt(3, FENCE, 0.00002, 0.00002, 40);
  const r = geoLib.verifyGeo({
    geo: { lat: FENCE.lat, lng: FENCE.lng, accuracy: 40, timestamp: now - 180000, samplePoints },
    fences: [FENCE], cfg: CFG, lastRecord: null, now,
  });
  const fresh = r.checks.find((c) => c.key === 'geo_fresh');
  check('时效校验通过', fresh.ok, fresh.detail);
  check('整体通过', r.ok === true);
}

console.log('\n【8】关键修复：融合点略出围栏但采样点都在围栏内，应判定通过');
{
  const now = Date.now();
  // 提交点在中心正东约 350 米（围栏 300 米外）
  const submit = { lat: FENCE.lat, lng: FENCE.lng + 0.00367 };
  // 3 个采样点在中心正东约 250 米（围栏内），距提交点约 100 米
  const samplePoints = ptsAt(3, { lat: FENCE.lat, lng: FENCE.lng + 0.00262 }, 0.00001, 0.00001, 40);
  const r = geoLib.verifyGeo({
    geo: { ...submit, accuracy: 40, timestamp: now, samplePoints },
    fences: [FENCE], cfg: CFG, lastRecord: null, now,
  });
  const fence = r.checks.find((c) => c.key === 'geo_fence');
  const cluster = r.checks.find((c) => c.key === 'geo_cluster');
  console.log(`  融合点距中心 ${Math.round(distMeters(submit, FENCE))} 米，采样点距中心 ${Math.round(distMeters(samplePoints[0], FENCE))} 米`);
  check('围栏判定通过', fence.ok, fence.detail);
  check('采样一致性通过', cluster.ok, cluster.detail);
  check('整体通过', r.ok === true);
}

console.log('\n【9】关键修复：位置连续性用 ts（毫秒时间戳）而非 time 字符串');
{
  const now = new Date('2026-12-09T12:00:00+08:00').getTime();
  const lastRecord = {
    ts: now - 600000,                                   // 10 分钟前
    time: new Date(now - 60000).toTimeString().slice(0, 8), // 若误用会变成 1 分钟前
    geo: { lat: FENCE.lat + 0.09, lng: FENCE.lng, accuracy: 40 }, // 约 10 公里外
  };
  const r = geoLib.verifyGeo({
    geo: {
      lat: FENCE.lat, lng: FENCE.lng, accuracy: 40, timestamp: now,
      samplePoints: ptsAt(3, FENCE, 0.00002, 0.00002, 40),
    },
    fences: [FENCE], cfg: CFG, lastRecord, now,
  });
  const speed = r.checks.find((c) => c.key === 'geo_speed');
  check('速度判定通过（60km/h）', speed.ok, speed.detail);
}

console.log('\n【10】无采样点时仍可正常校验（兼容旧客户端）');
{
  const now = Date.now();
  const r = geoLib.verifyGeo({
    geo: { lat: FENCE.lat, lng: FENCE.lng, accuracy: 40, timestamp: now },
    fences: [FENCE], cfg: CFG, lastRecord: null, now,
  });
  check('整体通过', r.ok === true);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
