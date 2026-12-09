/* 实人打卡 · 主流程 */
(function () {
  'use strict';

  // 自愈：若 geo.js 未加载（旧缓存页面导致 GeoLocator 缺失），自动强制刷新一次。
  // 用会话标记避免死循环；只刷新一次，之后仍缺失则给出明确提示。
  if (typeof window.GeoLocator === 'undefined') {
    try {
      if (!sessionStorage.getItem('geoSelfHeal')) {
        sessionStorage.setItem('geoSelfHeal', '1');
        location.reload(true);
        return;
      }
    } catch (_) {}
    const tip = document.getElementById('geoText');
    if (tip) tip.textContent = '页面版本过旧，请关闭本页后重新打开，或清除浏览器缓存';
    return;
  }

  const $ = (id) => document.getElementById(id);
  const views = {
    idle: $('viewIdle'),
    leave: $('viewLeave'),
    capture: $('viewCapture'),
    busy: $('viewBusy'),
    result: $('viewResult'),
  };

  let cfg = null;
  let stream = null;
  let geoResult = null;
  let geoBlocked = false;
  let restDay = false;
  let engine = null;
  let lastChallenge = null;
  let modelsReady = false;

  /* ------------------------------------------------------------ 视图切换 */

  function show(name) {
    Object.keys(views).forEach((k) => (views[k].hidden = k !== name));
    window.scrollTo(0, 0);
  }

  function setStep(n, state) {
    document.querySelectorAll('#stepper li').forEach((li) => {
      const s = Number(li.dataset.s);
      li.classList.remove('on', 'done', 'fail');
      if (s < n) li.classList.add('done');
      if (s === n) li.classList.add(state === 'fail' ? 'fail' : 'on');
    });
  }

  /* -------------------------------------------------------------- 定位 */

  function geoLine(cls, text) {
    const el = $('geoLine');
    el.className = 'geo-line' + (cls ? ' ' + cls : '');
    $('geoText').textContent = text;
  }

  // fetch 单次请求（带超时）
  function fetchJson(url, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; reject(new Error('请求超时')); }
      }, timeoutMs || 12000);
      const p = typeof AbortController !== 'undefined' ? new AbortController() : null;
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: p ? p.signal : undefined,
      }).then((res) => {
        if (!res.ok) throw new Error('服务器返回 HTTP ' + res.status);
        return res.json();
      }).then((data) => {
        if (!done) { done = true; clearTimeout(timer); resolve(data); }
      }).catch((e) => {
        if (!done) { done = true; clearTimeout(timer); reject(e); }
      });
    });
  }

  // XHR 兜底：部分微信/QQ 内置浏览器的 fetch 偶发 "Failed to fetch"，XHR 仍可用
  function xhrJson(url, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (err, data) => {
        if (done) return;
        done = true;
        err ? reject(err) : resolve(data);
      };
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.timeout = timeoutMs || 12000;
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try { finish(null, JSON.parse(xhr.responseText)); }
            catch (_) { finish(new Error('服务器响应格式错误')); }
          } else finish(new Error('服务器返回 HTTP ' + xhr.status));
        };
        xhr.onerror = () => finish(new Error('Failed to fetch'));
        xhr.ontimeout = () => finish(new Error('请求超时'));
        xhr.send(JSON.stringify(payload));
      } catch (_) {
        finish(new Error('Failed to fetch'));
      }
    });
  }

  // 带重试的 JSON POST：每轮先 fetch，失败立刻用 XHR 兜底；共重试多轮。
  async function postJson(url, payload, tries) {
    const n = tries || 3;
    let last;
    for (let i = 0; i < n; i++) {
      try {
        return await fetchJson(url, payload, 12000);
      } catch (e1) {
        last = e1;
        try {
          return await xhrJson(url, payload, 12000);
        } catch (e2) {
          last = e2;
          if (i < n - 1) await new Promise((r) => setTimeout(r, 500 * (i + 1)));
        }
      }
    }
    throw last;
  }

  function geoErrText(e) {
    const m = String((e && e.message) || e || '');
    if (/failed to fetch|networkerror|network|load failed/i.test(m)) return '网络连接失败，请检查网络（可切换 WiFi / 流量）后重试';
    if (/abort|timeout|超时/i.test(m)) return '请求超时，请检查网络后重试';
    if (/permission|denied|权限/i.test(m)) return '定位权限被拒绝，请在浏览器设置中允许本站获取位置';
    return m || '定位失败，请重试';
  }

  async function locate(autoRetry) {
    $('geoRetry').hidden = true;
    geoResult = null;
    geoBlocked = false;
    geoLine('', '正在获取实时定位…');

    // 第一步：采集定位。失败时自动重试一次（GPS 冷启动 / 信号闪烁很常见）
    let pos;
    try {
      pos = await GeoLocator.acquire({
        want: 5,
        maxWaitMs: 30000,
        maxAccuracy: cfg.maxAccuracy,
        hints: cfg.fences,
        onUpdate: (s, n) => {
          geoLine('', `定位中… 精度 ±${Math.round(s.accuracy)} 米（已采 ${n} 次，取最稳定的一组）`);
        },
      });
    } catch (e) {
      if (!autoRetry) {
        geoLine('', '定位未成功，正在自动重试一次…');
        return locate(true);
      }
      geoLine('bad', geoErrText(e));
      $('geoRetry').hidden = false;
      refreshStartBtn();
      return;
    }
    geoResult = pos; // 定位已拿到，即使后续校验请求失败也保留

    // 第二步：提交服务端校验。与定位采集分离，单独重试，不重复采集定位
    geoLine('', '正在校验定位…');
    let r;
    try {
      r = await postJson('/api/geo/check', { geo: pos }, 3);
    } catch (e) {
      geoBlocked = true;
      geoLine('bad', geoErrText(e) + '（定位已获取，请点重试）');
      $('geoRetry').hidden = false;
      refreshStartBtn();
      return;
    }

    if (r.distance == null) {
      geoBlocked = true;
      geoLine('bad', '管理员尚未设置打卡地址，请联系管理员');
    } else if (r.ok) {
      geoBlocked = false;
      const stable = pos.clusterSize > 1 ? `，已采 ${pos.clusterSize} 点取稳` : '';
      geoLine('ok', `已进入「${r.fence || '打卡点'}」范围（距中心 ${fmtDist(r.distance)}，精度 ±${Math.round(pos.accuracy)} 米${stable}）`);
    } else {
      geoBlocked = false;
      const fence = (r.checks || []).find((c) => c.key === 'geo_fence');
      geoLine('bad', fence ? fence.detail : '定位校验未通过');
    }
    refreshStartBtn();
  }

  function fmtDist(m) {
    return m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(2) + ' 公里';
  }

  function refreshStartBtn() {
    $('startBtn').disabled = restDay || !geoResult || geoBlocked;
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  /* ---------------------------------------------------------- 工作日判断 */

  const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function workDaysList() {
    return cfg && Array.isArray(cfg.workDays) && cfg.workDays.length ? cfg.workDays : [1, 2, 3, 4];
  }

  /** 今天不是上班日就显示休息提示，并禁用打卡
   *  工作日一律以服务器返回的 todayWorkDay 为准；客户端时钟/时区可能不准，
   *  不能用 new Date().getDay() 判断（否则电脑时间错了会把工作日误判成休息日）。
   *  仅在服务器未提供该字段时才回退到本地判断，兼容旧服务端。 */
  function checkWorkDay() {
    if (!cfg || !cfg.enforceWorkDays) return false;
    const serverSays = typeof cfg.todayWorkDay === 'boolean';
    const isWork = serverSays ? cfg.todayWorkDay : workDaysList().includes(new Date().getDay());
    if (isWork) return false;
    const label = serverSays && cfg.todayWeekday ? cfg.todayWeekday : WEEK_CN[new Date().getDay()];
    restDay = true;
    $('restBanner').hidden = false;
    $('restTitle').textContent = `今天是${label}，休息日`;
    $('restSub').textContent = '无需打卡，好好休息';
    $('geoLine').hidden = true;
    return true;
  }

  function workdaysInRange(a, b) {
    if (!a || !b) return 0;
    const days = workDaysList();
    let n = 0;
    const d = new Date(a + 'T00:00:00');
    const end = new Date(b + 'T00:00:00');
    let guard = 0;
    while (d <= end && guard++ < 400) {
      if (days.includes(d.getDay())) n++;
      d.setDate(d.getDate() + 1);
    }
    return n;
  }

  /* -------------------------------------------------------------- 摄像头 */

  async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('当前浏览器不支持摄像头，请使用 Chrome / Safari 最新版');
    }
    if (!window.isSecureContext) {
      throw new Error('摄像头需要 HTTPS 访问，请用 https:// 打开本页面');
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: 'user',
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 24, max: 30 },
      },
    });
    const v = $('cam');
    v.srcObject = stream;
    await v.play();
    resizeOverlay();
  }

  function closeCamera() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  }

  /* ------------------------------------------------------------ 遮罩绘制 */

  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  let drawState = { arrow: null, phase: 0 };

  function resizeOverlay() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = overlay.getBoundingClientRect();
    overlay.width = Math.round(r.width * dpr);
    overlay.height = Math.round(r.height * dpr);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function drawFrame() {
    requestAnimationFrame(drawFrame);
    const w = overlay.clientWidth;
    const h = overlay.clientHeight;
    if (!w) return;
    const t = performance.now() / 1000;
    octx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h * 0.40;
    const rx = w * 0.31;
    const ry = h * 0.265;

    // 椭圆外区域压暗，引导人脸入框
    octx.save();
    octx.fillStyle = 'rgba(8,12,22,0.5)';
    octx.beginPath();
    octx.rect(0, 0, w, h);
    octx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    octx.fill('evenodd');
    octx.restore();

    octx.beginPath();
    octx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    octx.strokeStyle = 'rgba(255,255,255,0.55)';
    octx.lineWidth = 2;
    octx.stroke();

    // 四角括号
    octx.strokeStyle = 'rgba(96,165,250,0.9)';
    octx.lineWidth = 3;
    octx.lineCap = 'round';
    const b = 20;
    const x0 = cx - rx, x1 = cx + rx, y0 = cy - ry, y1 = cy + ry;
    [
      [x0, y0 + b, x0, y0, x0 + b, y0],
      [x1 - b, y0, x1, y0, x1, y0 + b],
      [x0, y1 - b, x0, y1, x0 + b, y1],
      [x1 - b, y1, x1, y1, x1, y1 - b],
    ].forEach((p) => {
      octx.beginPath();
      octx.moveTo(p[0], p[1]);
      octx.lineTo(p[2], p[3]);
      octx.lineTo(p[4], p[5]);
      octx.stroke();
    });

    // 方向指引箭头
    const arrow = drawState.arrow;
    if (arrow) {
      const a = 0.55 + 0.45 * Math.sin(t * 4);
      octx.globalAlpha = a;
      octx.fillStyle = '#60a5fa';
      octx.strokeStyle = '#60a5fa';
      octx.lineWidth = 5;
      if (arrow === 'left' || arrow === 'right') {
        const dir = arrow === 'left' ? -1 : 1;
        const px = cx + dir * (rx + 34);
        const py = cy;
        octx.beginPath();
        octx.moveTo(px + dir * 14, py);
        octx.lineTo(px - dir * 12, py - 17);
        octx.lineTo(px - dir * 12, py + 17);
        octx.closePath();
        octx.fill();
        octx.globalAlpha = a * 0.5;
        for (let i = 1; i <= 2; i++) {
          octx.beginPath();
          octx.moveTo(px - dir * (26 + i * 20), py - 13);
          octx.lineTo(px - dir * (36 + i * 20), py);
          octx.lineTo(px - dir * (26 + i * 20), py + 13);
          octx.stroke();
        }
      } else if (arrow === 'down') {
        const px = cx;
        const py = cy + ry + 30;
        octx.beginPath();
        octx.moveTo(px, py + 20);
        octx.lineTo(px - 17, py - 4);
        octx.lineTo(px + 17, py - 4);
        octx.closePath();
        octx.fill();
      } else if (arrow === 'near') {
        const py = cy + ry + 26;
        [-1, 1].forEach((dir) => {
          const px = cx + dir * 26;
          octx.beginPath();
          octx.moveTo(px, py);
          octx.lineTo(px - dir * 12, py + 16);
          octx.lineTo(px + dir * 4, py + 16);
          octx.closePath();
          octx.fill();
        });
      }
      octx.globalAlpha = 1;
    }
  }

  /* --------------------------------------------------------------- 打卡 */

  async function startPunch() {
    const empNo = $('empNo').value.trim();
    setStep(2, 'on');
    show('capture');
    $('instr').textContent = '正在启动摄像头…';
    $('sub').textContent = '';

    // 模型首次下载较慢（约 5MB），先给个明确提示，避免用户以为卡住
    if (!modelsReady) {
      $('instr').textContent = '正在加载人脸模型…';
      $('sub').textContent = '首次使用需下载约 5MB 模型，请保持网络通畅';
      try {
        await LivenessModels.loadModels();
        modelsReady = true;
      } catch (e) {
        return failView('人脸模型加载失败', e.message || '请检查网络后重试');
      }
      $('instr').textContent = '正在启动摄像头…';
      $('sub').textContent = '';
    }

    try {
      await openCamera();
    } catch (e) {
      closeCamera();
      setStep(2, 'fail');
      return failView('无法打开摄像头', e.message || String(e));
    }

    try {
      // 1) 向服务端申请随机挑战题目
      const ch = await fetch('/api/challenge', { method: 'POST' }).then((r) => r.json());
      lastChallenge = ch;

      // 2) 执行活体
      $('stepPill').textContent = `1 / ${ch.seq.length}`;
      const DEBUG = /[?&]debug=1/.test(location.search);
      engine = new LivenessEngine({
        video: $('cam'),
        seq: ch.seq,
        debug: DEBUG,
        onMetrics: (m) => {
          const el = $('dbg');
          el.hidden = false;
          el.textContent =
            `fps ${m.fps}   ${m.step}\n` +
            `EAR ${m.ear.toFixed(3)} / 阈值 ${m.earThr.toFixed(3)}\n` +
            `MAR ${m.mar.toFixed(2)}  yaw ${m.yaw.toFixed(2)}\n` +
            `脸占 ${(m.ratio * 100).toFixed(0)}%`;
        },
        onStep: (s) => {
          $('stepPill').textContent = `${s.index + 1} / ${s.total}`;
          $('instr').textContent = s.text;
          $('sub').textContent = s.hint || '';
          drawState.arrow = s.arrow;
          $('bar').style.width = '0%';
        },
        onHint: (t) => ($('sub').textContent = t),
        onProgress: (p) => ($('bar').style.width = Math.min(100, p * 100) + '%'),
      });

      const evidence = await engine.run();
      drawState.arrow = null;

      // 3) 采集人脸特征（连拍 3 帧，服务端取最优，提升识别通过率）
      $('instr').textContent = '正在采集人脸特征';
      $('bar').style.width = '100%';
      const descriptors = await engine.captureDescriptors(3);
      if (!descriptors.length) throw new Error('未能提取人脸特征，请正对屏幕重试');

      // 4) 提交服务端判定
      setStep(3, 'on');
      show('busy');
      $('busyText').textContent = '正在校验活体与定位…';

      const res = await fetch('/api/punch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          empNo: empNo || undefined,
          sessionId: ch.sessionId,
          faceDescriptor: descriptors[0],
          faceDescriptors: descriptors,
          evidence,
          geo: geoResult,
        }),
      }).then((r) => r.json());

      closeCamera();

      if (res.error) {
        setStep(3, 'fail');
        return failView('打卡未完成', res.error);
      }

      setStep(4, res.ok ? 'on' : 'fail');
      renderResult(res);
    } catch (e) {
      closeCamera();
      setStep(2, 'fail');
      failView('检测中断', e.message || String(e));
    }
  }

  function resultCardEl() {
    return $('resultCard');
  }

  function renderResult(res) {
    const r = res.record || {};
    const card = resultCardEl();
    card.classList.toggle('fail', !res.ok);
    $('resultIcon').textContent = res.ok ? '✓' : '!';
    $('resultTitle').textContent = res.ok ? '打卡成功' : '打卡未通过';
    $('resultSub').textContent = res.ok
      ? `${r.name}（${r.empNo}）已记录${r.type === 'in' ? '上班' : '下班'}打卡`
      : res.message || '存在未通过的校验项';

    const meta = [];
    if (r.time) meta.push(`<div><b>${r.time.slice(0, 5)}</b><span>打卡时间</span></div>`);
    if (r.distance != null) meta.push(`<div><b>${fmtDist(r.distance)}</b><span>距打卡点</span></div>`);
    if (geoResult) meta.push(`<div><b>±${Math.round(geoResult.accuracy)}<span style="font-size:11px">米</span></b><span>定位精度</span></div>`);
    $('resultMeta').innerHTML = meta.join('');

    const list = $('checkList');
    list.innerHTML = (res.checks || [])
      .map((c) => {
        const cls = c.ok ? (c.soft ? 'ok' : 'ok') : c.soft ? 'warn' : 'no';
        const ic = c.ok ? '✓' : c.soft ? '!' : '×';
        return `<li class="${cls}"><span class="ic">${ic}</span><span><span class="k">${c.label}</span><span class="v">${c.detail}</span></span></li>`;
      })
      .join('');

    show('result');
  }

  function failView(title, msg) {
    const card = resultCardEl();
    card.classList.add('fail');
    $('resultIcon').textContent = '!';
    $('resultTitle').textContent = title;
    $('resultSub').textContent = msg;
    $('resultMeta').innerHTML = '';
    $('checkList').innerHTML = '';
    show('result');
  }

  function reset() {
    closeCamera();
    geoResult = null;
    setStep(1, 'on');
    show('idle');
    locate();
  }

  /* -------------------------------------------------------------- 请假 */

  function todayISO() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function updateLeaveSummary() {
    const a = $('lv-start').value;
    const b = $('lv-end').value || a;
    const box = $('lvSummary');
    if (!a) {
      box.hidden = true;
      return;
    }
    const n = workdaysInRange(a, b);
    box.hidden = false;
    box.textContent = n
      ? `本次共 ${n} 个上班日（休息日不计入）`
      : '所选区间内没有上班日，无需请假';
  }

  async function submitLeave() {
    const body = {
      empNo: $('lv-empNo').value.trim(),
      name: $('lv-name').value.trim(),
      startDate: $('lv-start').value,
      endDate: $('lv-end').value || $('lv-start').value,
      type: $('lv-type').value,
      reason: $('lv-reason').value.trim(),
    };
    if (!body.empNo || !body.name) return toast('请填写工号和姓名');
    if (!body.startDate) return toast('请选择开始日期');
    if (body.endDate < body.startDate) return toast('结束日期不能早于开始日期');

    const btn = $('lv-submit');
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const r = await fetch('/api/leaves', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '提交失败');
      toast('已提交，等待管理员审批');
      $('lv-reason').value = '';
      $('lvSummary').hidden = true;
      document.querySelector('.stepper').hidden = false;
      show('idle');
    } catch (e) {
      toast(e.message || '提交失败');
    } finally {
      btn.disabled = false;
      btn.textContent = '提交申请';
    }
  }

  function bindLeave() {
    $('leaveBtn').addEventListener('click', () => {
      document.querySelector('.stepper').hidden = true;
      $('lv-empNo').value = $('empNo').value.trim();
      if (!$('lv-start').value) $('lv-start').value = todayISO();
      if (!$('lv-end').value) $('lv-end').value = todayISO();
      updateLeaveSummary();
      show('leave');
    });
    $('lv-back').addEventListener('click', () => {
      document.querySelector('.stepper').hidden = false;
      show('idle');
    });
    ['lv-start', 'lv-end'].forEach((id) => $(id).addEventListener('change', updateLeaveSummary));
    $('lv-submit').addEventListener('click', submitLeave);
  }

  /* ---------------------------------------------------------------- 启动 */

  async function boot() {
    setStep(1, 'on');
    drawFrame();
    window.addEventListener('resize', () => {
      if (!views.capture.hidden) resizeOverlay();
    });

    try {
      cfg = await fetch('/api/config').then((r) => r.json());
      $('siteName').textContent = cfg.siteName || '实人打卡';
      $('company').textContent = cfg.company || '';
      document.title = cfg.siteName || '实人打卡';
    } catch (e) {
      geoLine('bad', '无法连接服务器');
      return;
    }

    bindLeave();

    // 休息日：不定位、不预热模型，直接停下
    if (checkWorkDay()) {
      $('startBtn').disabled = true;
      $('startBtn').textContent = '今日无需打卡';
      return;
    }

    if (!window.isSecureContext) {
      geoLine('bad', '当前页面不是 HTTPS，浏览器将拒绝摄像头与定位');
      return;
    }
    if (!cfg.fences || !cfg.fences.length) {
      geoLine('bad', '管理员尚未设置打卡地址');
      geoBlocked = true;
    }

    $('geoRetry').addEventListener('click', locate);
    $('startBtn').addEventListener('click', startPunch);
    $('againBtn').addEventListener('click', reset);

    locate();
    // 后台预热人脸模型，减少点击后的等待
    LivenessModels.loadModels()
      .then(() => (modelsReady = true))
      .catch(() => {});
  }

  boot();
})();
