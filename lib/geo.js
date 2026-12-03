'use strict';

const R = 6371008.8; // 地球平均半径（米）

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
  const push = (key, label, ok, detail) => checks.push({ key, label, ok, detail });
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

  // 精度：精度值越大误差越大，超过阈值说明定位不可靠
  const acc = Number(geo.accuracy);
  const accOk = Number.isFinite(acc) && acc > 0 && acc <= cfg.maxAccuracy;
  push(
    'geo_accuracy',
    '定位精度',
    accOk,
    Number.isFinite(acc) ? `±${acc.toFixed(0)} 米（上限 ${cfg.maxAccuracy} 米）` : '无精度信息'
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

  const inFence = nearest.distance <= nearest.fence.radius;
  push(
    'geo_fence',
    '电子围栏',
    inFence,
    inFence
      ? `在「${nearest.fence.name}」范围内，距中心 ${Math.round(nearest.distance)} 米（允许 ${nearest.fence.radius} 米）`
      : `不在任何打卡点范围内，最近的是「${nearest.fence.name}」，距 ${
          nearest.distance < 1000 ? Math.round(nearest.distance) + ' 米' : (nearest.distance / 1000).toFixed(2) + ' 公里'
        }（允许 ${nearest.fence.radius} 米）`
  );

  // 定位时间新鲜度：超过 2 分钟的坐标不接受（防重放旧的定位数据）
  const ts = Number(geo.timestamp);
  const freshOk = Number.isFinite(ts) && Math.abs(now - ts) <= 120000;
  push('geo_fresh', '定位时效', freshOk, Number.isFinite(ts) ? `${Math.round((now - ts) / 1000)} 秒前采集` : '缺少采集时间');

  // 瞬移检测：与本人上一条记录的速度是否超过物理可能
  let speedOk = true;
  let speedDetail = '无历史记录可比对';
  if (lastRecord && validCoord(lastRecord.geo)) {
    const dt = (now - new Date(lastRecord.time).getTime()) / 1000;
    const dd = distanceMeters(geo, lastRecord.geo);
    if (dt > 0) {
      const kmh = (dd / dt) * 3.6;
      speedOk = kmh <= th.maxSpeedKmh;
      speedDetail = `相对上次打卡 ${dd < 1000 ? dd.toFixed(0) + ' 米' : (dd / 1000).toFixed(1) + ' 公里'} / ${Math.round(dt / 60)} 分钟 ≈ ${kmh.toFixed(0)} km/h`;
    }
  }
  push('geo_speed', '位置连续性', speedOk, speedDetail);

  // 前端自报的可疑标记（模拟定位等）
  if (geo.suspect) {
    push('geo_suspect', '设备定位异常', false, String(geo.suspectReason || '检测到疑似模拟定位'));
  }

  const ok = checks.every((c) => c.ok);
  return { ok, distance: nearest.distance, fence: nearest.fence, checks };
}

module.exports = { distanceMeters, verifyGeo, validCoord };
