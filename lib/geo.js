'use strict';

const R = 6371008.8; // 地球平均半径（米）

// 定位时效上限：活体检测本身要几十秒，用户操作也需要时间，2 分钟太容易误伤。
// 防重放由采样一致性 + 位置连续性共同保证，这里放宽到 5 分钟。
const MAX_AGE_MS = 5 * 60 * 1000;
// 聚类一致性：提交的是簇内等权平均点，与单个采样点必然有偏差，120 米过严。
const CLUSTER_TOLERANCE_M = 200;
// 采样点辅助判定围栏所需的最少点数与占比
const SAMPLE_SUPPORT_MIN = 3;
const SAMPLE_SUPPORT_RATIO = 0.5;

function toRad(d) {
  return (d * Math.PI) / 180;
}

/** 两点间球面距离（米） */
function distanceMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function validCoord(p) {
  return (
    p &&
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lng) <= 180
  );
}

/**
 * 服务端定位校验。前端传上来的坐标一律视为不可信，这里做完整复核。
 * fences 支持多个打卡点，落在任意一个范围内即通过。
 * 返回 { ok, distance, fence, checks[] }
 */
function verifyGeo({ geo, fences, fence, cfg, lastRecord, now }) {
  const checks = [];
  const push = (key, label, ok, detail, soft) =>
    checks.push({ key, label, ok, detail, soft: !!soft });
  const th = cfg.thresholds;

  // 兼容单打卡点的旧调用
  const list = Array.isArray(fences) ? fences : fence ? [fence] : [];

  if (!cfg.requireGeo) {
    push('geo_off', '定位校验', true, '当前未开启定位校验');
    return { ok: true, distance: null, fence: null, checks };
  }

  if (!validCoord(geo)) {
    push('geo_valid', '定位数据', false, '未获取到有效经纬度');
    return { ok: false, distance: null, fence: null, checks };
  }
  push('geo_valid', '定位数据', true, `${geo.lat.toFixed(6)}, ${geo.lng.toFixed(6)}`);

  // 采样点数量：多点聚类融合后精度更可靠，容忍度适当放宽
  const pts = Array.isArray(geo.samplePoints) ? geo.samplePoints.filter(validCoord) : [];
  const sampleCount = pts.length;

  // 精度：精度值越大误差越大。多点聚类的融合结果按上限的 1.5 倍放行。
  const acc = Number(geo.accuracy);
  const accLimit = sampleCount >= 3 ? cfg.maxAccuracy * 1.5 : cfg.maxAccuracy;
  const accOk = Number.isFinite(acc) && acc > 0 && acc <= accLimit;
  push(
    'geo_accuracy',
    '定位精度',
    accOk,
    Number.isFinite(acc)
      ? `±${acc.toFixed(0)} 米（上限 ${Math.round(accLimit)} 米${sampleCount >= 3 ? '，多点融合已放宽' : ''}）`
      : '无精度信息'
  );

  // 找出距离最近的打卡点
  const usable = list.filter((f) => validCoord(f) && Number(f.radius) > 0);
  if (!usable.length) {
    push('geo_fence_config', '打卡点配置', false, '后台尚未设置任何打卡点');
    return { ok: false, distance: null, fence: null, checks };
  }

  let nearest = null;
  for (const f of usable) {
    const d = distanceMeters(geo, f);
    if (!nearest || d < nearest.distance) nearest = { fence: f, distance: d };
  }

  let inFence = nearest.distance <= nearest.fence.radius;
  let supportNote = '';

  // 采样点辅助判定：融合点可能因平均被拉到围栏外几十米，但人确实采到了围栏内的点。
  // 只要足够多的采样点落在围栏内，就认定为在打卡范围，避免"人在地点却判失败"。
  if (!inFence && sampleCount >= SAMPLE_SUPPORT_MIN) {
    let insideCount = 0;
    for (const p of pts) {
      for (const f of usable) {
        if (distanceMeters(p, f) <= f.radius) { insideCount++; break; }
      }
    }
    const ratio = insideCount / sampleCount;
    if (insideCount >= SAMPLE_SUPPORT_MIN && ratio >= SAMPLE_SUPPORT_RATIO) {
      inFence = true;
      supportNote = `；${insideCount}/${sampleCount} 个采样点在围栏内，按采样点判定通过`;
    }
  }

  push(
    'geo_fence',
    '电子围栏',
    inFence,
    inFence
      ? `在「${nearest.fence.name}」范围内，距中心 ${Math.round(nearest.distance)} 米（允许 ${nearest.fence.radius} 米）${supportNote}`
      : `不在任何打卡点范围内，最近的是「${nearest.fence.name}」，距 ${
          nearest.distance < 1000 ? Math.round(nearest.distance) + ' 米' : (nearest.distance / 1000).toFixed(2) + ' 公里'
        }（允许 ${nearest.fence.radius} 米）`
  );

  // 定位时间新鲜度
  const ts = Number(geo.timestamp);
  const freshOk = Number.isFinite(ts) && Math.abs(now - ts) <= MAX_AGE_MS;
  push(
    'geo_fresh',
    '定位时效',
    freshOk,
    Number.isFinite(ts) ? `${Math.round((now - ts) / 1000)} 秒前采集（上限 ${MAX_AGE_MS / 1000} 秒）` : '缺少采集时间'
  );

  // 瞬移检测：与本人上一条记录的速度是否超过物理可能。
  // 注意：记录里 ts 才是毫秒时间戳，time 只是 "HH:mm:ss" 字符串，不能用来算间隔。
  let speedOk = true;
  let speedDetail = '无历史记录可比对';
  if (lastRecord && validCoord(lastRecord.geo)) {
    const lastTs = Number(lastRecord.ts) || new Date(lastRecord.time).getTime();
    const dt = (now - lastTs) / 1000;
    const dd = distanceMeters(geo, lastRecord.geo);
    if (dt > 0) {
      const kmh = (dd / dt) * 3.6;
      speedOk = kmh <= th.maxSpeedKmh;
      speedDetail = `相对上次打卡 ${dd < 1000 ? dd.toFixed(0) + ' 米' : (dd / 1000).toFixed(1) + ' 公里'} / ${Math.round(dt / 60)} 分钟 ≈ ${kmh.toFixed(0)} km/h`;
    }
  }
  push('geo_speed', '位置连续性', speedOk, speedDetail);

  // 聚类一致性：提交的坐标必须落在采样点附近，防止伪造一个"平均坐标"绕过围栏校验。
  // 阈值放宽到 200 米，因为簇内等权平均点与单个采样点必然有偏差。
  if (sampleCount) {
    let nearestSample = Infinity;
    for (const p of pts) nearestSample = Math.min(nearestSample, distanceMeters(geo, p));
    const consistent = nearestSample <= CLUSTER_TOLERANCE_M;
    push(
      'geo_cluster',
      '采样一致性',
      consistent,
      consistent
        ? `提交位置与最近采样点相距 ${Math.round(nearestSample)} 米（${sampleCount} 点聚类）`
        : `提交位置偏离所有采样点，最近 ${Math.round(nearestSample)} 米`
    );
  }

  // 前端自报的可疑标记：城市高楼反射会导致偶发大幅跳变，这里只作软提示，
  // 不拦截打卡（真要作弊可以直接不上报此标记，硬拦截只会误伤真人）。
  if (geo.suspect) {
    push(
      'geo_suspect',
      '设备定位异常',
      false,
      String(geo.suspectReason || '检测到疑似模拟定位'),
      true
    );
  }

  const ok = checks.filter((c) => !c.soft).every((c) => c.ok);
  return { ok, distance: nearest.distance, fence: nearest.fence, checks };
}

module.exports = { distanceMeters, verifyGeo, validCoord };
