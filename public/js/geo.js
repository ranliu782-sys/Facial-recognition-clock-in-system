/*
 * 实时定位采集
 * ---------------------------------------------------------------
 * 只负责采集与质量筛选，是否在围栏内由服务端判定。
 * 采多个样本取最优簇，避免单次定位漂移。
 */
(function (global) {
  'use strict';

  function supported() {
    return !!(global.navigator && navigator.geolocation);
  }

  function getCurrentRaw(timeout) {
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: true,
        timeout: timeout || 12000,
        maximumAge: 0,
      });
    });
  }

  /**
   * 实时采样：持续监听，直到拿到 N 个可用样本或超时。
   * onUpdate(pos) 用于界面实时显示精度变化。
   */
  function acquire(opts) {
    const o = Object.assign({ want: 5, maxWaitMs: 15000, maxAccuracy: 80 }, opts || {});
    return new Promise((resolve, reject) => {
      if (!supported()) return reject(new Error('当前浏览器不支持定位'));
      if (!global.isSecureContext) {
        return reject(new Error('定位功能需要 HTTPS 访问，请使用 https:// 打开'));
      }

      const samples = [];
      let watchId = null;
      let finished = false;
      const t0 = Date.now();

      const finish = (err) => {
        if (finished) return;
        finished = true;
        if (watchId != null) navigator.geolocation.clearWatch(watchId);
        clearTimeout(timer);
        if (err) return reject(err);
        const picked = pick(samples, o.maxAccuracy);
        if (!picked) {
          return reject(new Error(`定位精度不足（当前 ±${samples.length ? Math.round(samples[samples.length - 1].accuracy) : '?'} 米），请到室外或窗边重试`));
        }
        resolve(picked);
      };

      const timer = setTimeout(() => {
        finish(samples.length ? null : new Error('定位超时，请检查是否开启了位置权限与 GPS'));
      }, o.maxWaitMs);

      const onPos = (pos) => {
        const c = pos.coords;
        const s = {
          lat: c.latitude,
          lng: c.longitude,
          accuracy: c.accuracy,
          altitude: c.altitude,
          speed: c.speed,
          timestamp: pos.timestamp || Date.now(),
        };
        samples.push(s);
        if (o.onUpdate) o.onUpdate(s, samples.length);

        // 已经攒够足够多且精度够好的样本，提前结束
        const good = samples.filter((x) => x.accuracy > 0 && x.accuracy <= o.maxAccuracy);
        if (good.length >= o.want && Date.now() - t0 > 2500) finish(null);
      };

      const onErr = (e) => {
        const map = {
          1: '定位权限被拒绝，请在浏览器设置中允许本站获取位置',
          2: '无法获取位置信息，请检查 GPS 是否开启',
          3: '定位超时，请重试',
        };
        finish(new Error(map[e.code] || '定位失败'));
      };

      watchId = navigator.geolocation.watchPosition(onPos, onErr, {
        enableHighAccuracy: true,
        timeout: o.maxWaitMs,
        maximumAge: 0,
      });
    });
  }

  /** 从样本里挑最可靠的位置：优先精度高的一簇，做加权平均 */
  function pick(samples, maxAccuracy) {
    const valid = samples.filter((s) => s.accuracy > 0 && Number.isFinite(s.lat) && Number.isFinite(s.lng));
    if (!valid.length) return null;
    valid.sort((a, b) => a.accuracy - b.accuracy);
    const best = valid.slice(0, Math.min(3, valid.length));
    if (best[0].accuracy > maxAccuracy * 2.5) return null;

    // 只在彼此接近的样本间平均，防止把漂移点算进来
    const anchor = best[0];
    const near = best.filter((s) => Math.hypot(s.lat - anchor.lat, s.lng - anchor.lng) < 0.0015);
    const list = near.length ? near : [anchor];

    let wsum = 0, lat = 0, lng = 0;
    for (const s of list) {
      const w = 1 / Math.max(1, s.accuracy * s.accuracy);
      wsum += w;
      lat += s.lat * w;
      lng += s.lng * w;
    }

    const result = {
      lat: lat / wsum,
      lng: lng / wsum,
      accuracy: Math.round(anchor.accuracy),
      timestamp: Date.now(),
      samples: samples.length,
      source: 'gps',
    };

    // 模拟定位的可疑特征（仅供参考，服务端会再判一次）
    const suspectReasons = [];
    if (anchor.accuracy === 0) suspectReasons.push('精度值为 0，疑似模拟');
    const jump = samples.some(
      (s, i) => i > 0 && Math.hypot(s.lat - samples[i - 1].lat, s.lng - samples[i - 1].lng) > 0.01
    );
    if (jump) suspectReasons.push('定位点瞬间大幅度跳变');
    if (suspectReasons.length) {
      result.suspect = true;
      result.suspectReason = suspectReasons.join('；');
    }
    return result;
  }

  global.GeoLocator = { supported, acquire, getCurrentRaw };
})(window);
