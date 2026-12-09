/*
 * 实时定位采集
 * ---------------------------------------------------------------
 * 只负责采集与质量筛选，是否在围栏内由服务端判定。
 *
 * 关键经验：
 * 1) 手机上报的 accuracy 经常是假的。室内 GPS 弱时改用 WiFi/基站，位置能漂几百米，
 *    但 accuracy 却报 ±1~5 米。绝不能只按 accuracy 排序——那等于专门挑漂移点。
 *    改为：多点采样 → 空间聚类 → 选最可信的一簇 → 簇内等权平均。
 * 2) watchPosition 中途偶尔报一次错误是常态（GPS 冷启动、室内信号闪烁），
 *    不能一次报错就放弃整次采集。
 * 3) 单次定位的 accuracy 只是参考，聚类融合后精度更高。上报精度取簇内中位数
 *    并封顶到配置上限，不再用簇内离散度人为拉高（那会把正常打卡拦成"精度不足"）。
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

  /** 球面距离（米） */
  function distMeters(a, b) {
    const R = 6371008.8;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const la1 = rad(a.lat);
    const la2 = rad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function centroid(items) {
    let lat = 0, lng = 0;
    for (const s of items) { lat += s.lat; lng += s.lng; }
    return { lat: lat / items.length, lng: lng / items.length };
  }

  function median(nums) {
    const a = nums.slice().sort((x, y) => x - y);
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  /**
   * 实时采样：持续监听，直到拿到 N 个可用样本或超时。
   * onUpdate(pos, n) 用于界面实时显示精度变化。
   * hints: 打卡点列表，用于选簇时优先取真实工位附近的点。
   */
  function acquire(opts) {
    const o = Object.assign(
      { want: 5, maxWaitMs: 30000, maxAccuracy: 80, hints: null },
      opts || {}
    );
    return new Promise((resolve, reject) => {
      if (!supported()) return reject(new Error('当前浏览器不支持定位'));
      if (!global.isSecureContext) {
        return reject(new Error('定位功能需要 HTTPS 访问，请使用 https:// 打开'));
      }

      const samples = [];
      let watchId = null;
      let finished = false;
      let lastError = null;
      const t0 = Date.now();

      const finish = (err) => {
        if (finished) return;
        finished = true;
        if (watchId != null) navigator.geolocation.clearWatch(watchId);
        clearTimeout(timer);
        // 有样本时忽略最后一次报错，用已采到的点正常收敛
        if (err && !samples.length) return reject(err);
        const picked = pick(samples, o.maxAccuracy, o.hints);
        if (!picked) {
          const last = samples.length ? Math.round(samples[samples.length - 1].accuracy) : '?';
          return reject(new Error(`定位精度不足（当前 ±${last} 米），请到窗边或室外重试`));
        }
        resolve(picked);
      };

      const timer = setTimeout(() => {
        if (!samples.length) {
          finish(lastError || new Error('定位超时，请检查是否开启了位置权限与 GPS'));
        } else {
          finish(null);
        }
      }, o.maxWaitMs);

      const onPos = (pos) => {
        const c = pos.coords;
        const s = {
          lat: c.latitude,
          lng: c.longitude,
          accuracy: c.accuracy,
          altitude: c.altitude,
          speed: c.speed,
          // 用"采集时刻"而非设备返回的时间，避免设备时钟偏差导致时效校验失败
          timestamp: Date.now(),
        };
        if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) return;
        samples.push(s);
        if (o.onUpdate) o.onUpdate(s, samples.length);

        // 攒够足够样本就提前结束（不只看 accuracy，避免被假精度骗到提前收工）
        const useful = samples.filter((x) => x.accuracy > 0 && x.accuracy <= o.maxAccuracy);
        if (useful.length >= o.want && Date.now() - t0 > 2000) finish(null);
      };

      const onErr = (e) => {
        const map = {
          1: '定位权限被拒绝，请在浏览器设置中允许本站获取位置',
          2: '暂时无法获取位置信息，正在重试…',
          3: '定位响应超时，正在重试…',
        };
        lastError = new Error(map[e.code] || '定位失败，正在重试…');
        // 权限被拒绝是确定性失败，没必要继续等；其余错误继续采样
        if (e.code === 1) finish(lastError);
      };

      watchId = navigator.geolocation.watchPosition(onPos, onErr, {
        enableHighAccuracy: true,
        timeout: o.maxWaitMs,
        maximumAge: 0,
      });
    });
  }

  /**
   * 从样本里挑最可靠的位置：空间聚类 + 分级选簇 + 等权平均。
   * accuracy 只作参考，不再作为首要筛选依据。
   */
  function pick(samples, maxAccuracy, hints) {
    const valid = samples.filter(
      (s) => s.accuracy > 0 && Number.isFinite(s.lat) && Number.isFinite(s.lng)
    );
    if (!valid.length) return null;

    const centers = (Array.isArray(hints) ? hints : []).filter(
      (f) => f && Number.isFinite(f.lat) && Number.isFinite(f.lng)
    );
    const radiusOf = (f) => (Number(f.radius) > 0 ? Number(f.radius) : 300);
    const distToFences = (p) => {
      let best = Infinity, bestFence = null;
      for (const f of centers) {
        const d = distMeters(p, f);
        if (d < best) { best = d; bestFence = f; }
      }
      return { dist: best, fence: bestFence };
    };

    // 1) 空间聚类：100 米内视为同一位置，质心动态更新（避免单链渐变把漂移点和真实点黏成一簇）
    const CLUSTER_R = 100;
    const clusters = [];
    for (const s of valid) {
      let hit = null, hitDist = Infinity;
      for (const c of clusters) {
        const d = distMeters(s, c.center);
        if (d < hitDist) { hitDist = d; hit = c; }
      }
      if (hit && hitDist <= CLUSTER_R) {
        hit.items.push(s);
        hit.center = centroid(hit.items);
      } else {
        clusters.push({ items: [s], center: { lat: s.lat, lng: s.lng } });
      }
    }

    // 2) 选簇：优先取落在打卡点范围内的簇；否则取离打卡点最近且样本多的簇。
    //    关键：样本数只在"同样靠近打卡点"的簇之间比较，避免漂移簇靠数量碾压。
    let list;
    const inside = clusters.filter((c) => {
      const { dist, fence } = distToFences(c.center);
      return fence && dist <= radiusOf(fence);
    });
    if (inside.length) {
      inside.sort((a, b) => b.items.length - a.items.length);
      list = inside[0].items;
    } else if (centers.length) {
      const score = (c) => {
        const { dist } = distToFences(c.center);
        const proximity = Math.max(0, 1 - dist / 1000);
        return proximity * 12 + c.items.length;
      };
      clusters.sort((a, b) => score(b) - score(a));
      list = clusters[0].items;
    } else {
      clusters.sort((a, b) => b.items.length - a.items.length);
      list = clusters[0].items;
    }

    // 3) 簇内等权平均：不受个别"假精度"点牵引
    const center = centroid(list);
    const spread = Math.max.apply(null, list.map((s) => distMeters(s, center)));

    // 4) 上报精度：聚类已降低误差，取簇内中位数并封顶到配置上限。
    //    不再用 spread 把精度拉高——那会让明明在工位的打卡被判"精度不足"。
    const accMedian = median(list.map((s) => s.accuracy));
    const reportedAcc = Math.round(Math.max(1, Math.min(accMedian, maxAccuracy || 80)));

    const result = {
      lat: center.lat,
      lng: center.lng,
      accuracy: reportedAcc,
      timestamp: Date.now(),
      samples: samples.length,
      clusterSize: list.length,
      spread: Math.round(spread),
      source: 'gps',
      // 上报采样点，供服务端交叉验证是否真的采过这些位置
      samplePoints: samples.slice(-15).map((s) => ({
        lat: +s.lat.toFixed(6),
        lng: +s.lng.toFixed(6),
        accuracy: Math.round(s.accuracy),
      })),
    };

    // 可疑标记放宽：只有极大幅跳变才标记，避免城市高楼反射误伤正常打卡。
    // 服务端将其作为软提示，不会因此拦截打卡。
    const reasons = [];
    const jump = samples.some(
      (s, i) => i > 0 && distMeters(s, samples[i - 1]) > 3000
    );
    if (jump) reasons.push('定位点瞬间跳变超过 3 公里');
    if (reasons.length) {
      result.suspect = true;
      result.suspectReason = reasons.join('；');
    }
    return result;
  }

  global.GeoLocator = { supported, acquire, getCurrentRaw, distMeters, pick };
})(window);
