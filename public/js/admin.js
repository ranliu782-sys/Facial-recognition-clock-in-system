/* 管理后台：登录 / 人员 / 打卡地址 / 记录 / 设置 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const KEY = 'clockin_session';

  let token = localStorage.getItem(KEY) || '';
  let me = null;
  let loginPassword = '';
  let employees = [];
  let fences = [];
  let cfg = {};
  let stream = null;
  let pending = null; // { method, descriptor, evidence, sessionId, photo }
  let editing = null; // 正在编辑的人员（null 表示新增）
  let method = 'camera';

  /* ------------------------------------------------------------ 基础工具 */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  async function api(path, opt) {
    const o = opt || {};
    o.headers = Object.assign({}, o.headers, { Authorization: 'Bearer ' + token });
    if (o.body && typeof o.body === 'object') {
      o.headers['Content-Type'] = 'application/json';
      o.body = JSON.stringify(o.body);
    }
    const r = await fetch(path, o);
    if (r.status === 401) {
      doLogout(true);
      throw new Error('登录已失效，请重新登录');
    }
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    if (!r.ok) throw new Error((data && data.error) || `请求失败 (${r.status})`);
    return data;
  }

  function show(view) {
    ['loginView', 'pwdView', 'appView'].forEach((v) => ($(v).hidden = v !== view));
    window.scrollTo(0, 0);
  }

  /* ---------------------------------------------------------------- 登录 */

  async function doLogin() {
    const username = $('lgUser').value.trim();
    const password = $('lgPass').value;
    if (!username || !password) return toast('请输入账号和密码');
    try {
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '登录失败');

      token = d.token;
      loginPassword = password;
      localStorage.setItem(KEY, token);
      me = d.admin;
      $('lgPass').value = '';

      if (d.admin.mustChangePassword) return show('pwdView');
      enterApp();
    } catch (e) {
      toast(e.message);
    }
  }

  function doLogout(silent) {
    if (!silent) api('/api/logout', { method: 'POST' }).catch(() => {});
    token = '';
    me = null;
    localStorage.removeItem(KEY);
    closeModal();
    show('loginView');
  }

  async function enterApp() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    $('whoAmI').textContent = me ? `${me.name}（${me.username}）` : '';
    show('appView');
    checkSecure();
    await Promise.all([loadStaff(), loadFences(), loadSystem()]);
    loadRecords();
    loadAlerts();
    loadServerTime();
    LivenessModels.loadModels().catch(() => {});
  }

  /** HTTP 下浏览器禁摄像头与定位，直接给可点击的 HTTPS 地址 */
  function checkSecure() {
    const n = $('httpNotice');
    if (window.isSecureContext) {
      n.hidden = true;
      return;
    }
    n.hidden = false;
    const url = `https://${location.hostname}:8443${location.pathname}`;
    const a = $('httpsHint');
    a.textContent = url;
    a.href = url;
  }

  /* ---------------------------------------------------------------- 改密 */

  async function submitNewPassword() {
    const a = $('np1').value;
    const b = $('np2').value;
    if (a.length < 6) return toast('新密码至少 6 位');
    if (a !== b) return toast('两次输入的密码不一致');
    try {
      await api('/api/admin/password', { method: 'POST', body: { oldPassword: loginPassword, newPassword: a } });
      // 改密后会话失效，用新密码重新登录
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: me.username, password: a }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '登录失败');
      token = d.token;
      loginPassword = a;
      me = d.admin;
      localStorage.setItem(KEY, token);
      toast('密码已更新');
      enterApp();
    } catch (e) {
      toast(e.message);
    }
  }

  /* ------------------------------------------------------------ 人员管理 */

  async function loadStaff() {
    try {
      const kw = $('s-kw').value.trim();
      employees = await api('/api/employees' + (kw ? '?kw=' + encodeURIComponent(kw) : ''));
      renderStaff();
    } catch (e) {
      toast(e.message);
    }
  }

  function renderStaff() {
    if (!employees.length) {
      $('staffList').innerHTML = '<li class="empty">还没有人员，点右上角「+ 新增」添加</li>';
      return;
    }
    $('staffList').innerHTML = employees
      .map((e) => {
        const photo = e.photo
          ? `<img class="avatar" src="/photos/${encodeURIComponent(e.photo)}?token=${encodeURIComponent(token)}" alt="">`
          : `<div class="avatar">${esc((e.name || '?').slice(0, 1))}</div>`;
        const risk = e.enrollMethod === 'photo' ? '<span class="tag risk">照片建档</span>' : '';
        const noFace = e.hasFace ? '' : '<span class="tag bad">无人脸</span>';
        return `<li data-emp="${esc(e.empNo)}">
          ${photo}
          <div style="flex:1">
            <div class="who">${esc(e.name)} <span class="meta">${esc(e.empNo)}</span>${risk}${noFace}</div>
            <div class="meta">${esc(e.dept || '未填部门')}${e.phone ? ' · ' + esc(e.phone) : ''}</div>
          </div>
          <div class="acts">
            <button class="edit">编辑</button>
            <button class="del">删除</button>
          </div>
        </li>`;
      })
      .join('');

    $('staffList').querySelectorAll('li[data-emp]').forEach((li) => {
      const empNo = li.dataset.emp;
      const person = employees.find((x) => x.empNo === empNo);
      li.querySelector('.edit').addEventListener('click', () => openModal(person));
      li.querySelector('.del').addEventListener('click', async () => {
        if (!confirm(`确认删除「${person.name}」的人脸与资料？`)) return;
        try {
          await api('/api/employees/' + encodeURIComponent(empNo), { method: 'DELETE' });
          toast('已删除');
          loadStaff();
        } catch (e) {
          toast(e.message);
        }
      });
    });
  }

  /* ---------------------------------------------------------------- 弹窗 */

  function setMethod(m) {
    method = m;
    document.querySelectorAll('#methodTabs button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
    $('paneCamera').hidden = m !== 'camera';
    $('panePhoto').hidden = m !== 'photo';
    pending = pending && pending.method === m ? pending : null;
    refreshSaveBtn();
  }

  function refreshSaveBtn() {
    const baseOk = $('m-empNo').value.trim() && $('m-name').value.trim();
    // 编辑时若未重新采集人脸，也允许仅更新资料
    const faceOk = !!(pending && pending.descriptor) || (editing && editing.hasFace);
    $('m-save').disabled = !(baseOk && faceOk);
  }

  function openModal(person) {
    editing = person || null;
    pending = null;
    $('m-title').textContent = person ? '编辑人员' : '新增人员';
    $('m-empNo').value = person ? person.empNo : '';
    $('m-empNo').disabled = !!person;
    $('m-name').value = person ? person.name : '';
    $('m-dept').value = person ? person.dept || '' : '';
    $('m-phone').value = person ? person.phone || '' : '';
    $('e-instr').textContent = '点击下方按钮开始核验';
    $('e-sub').textContent = person && person.hasFace ? '已有人脸，可重新采集覆盖' : '需要完成随机动作，确认是真人';
    $('e-bar').style.width = '0%';
    $('photoPrev').className = 'photo-prev';
    $('photoPrev').style.backgroundImage = '';
    $('photoPrev').textContent = '点击选择照片，或拖进来 / Ctrl+V 粘贴';
    $('photoFile').value = '';
    $('riskAck').checked = false;
    setMethod('camera');
    $('modal').hidden = false;
    refreshSaveBtn();
  }

  function closeModal() {
    $('modal').hidden = true;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  }

  /* ------------------------------------------------------- 摄像头活体录入 */

  async function openCamera() {
    if (!window.isSecureContext) throw new Error('需要 HTTPS 才能打开摄像头');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
    });
    const v = $('ev');
    v.srcObject = stream;
    await v.play();
  }

  async function runCapture() {
    const btn = $('e-start');
    btn.disabled = true;
    try {
      if (!stream) await openCamera();
      const ch = await fetch('/api/challenge', { method: 'POST' }).then((r) => r.json());
      const engine = new LivenessEngine({
        video: $('ev'),
        seq: ch.seq,
        onStep: (s) => {
          $('e-instr').textContent = s.text;
          $('e-sub').textContent = s.hint || '';
          $('e-bar').style.width = '0%';
        },
        onHint: (t) => ($('e-sub').textContent = t),
        onProgress: (p) => ($('e-bar').style.width = Math.min(100, p * 100) + '%'),
      });
      const evidence = await engine.run();
      $('e-instr').textContent = '正在提取人脸特征';
      const descriptor = await engine.captureDescriptor();
      if (!descriptor) throw new Error('未提取到人脸特征');
      const photo = engine.captureThumb();

      pending = { method: 'camera', descriptor, evidence, sessionId: ch.sessionId, photo };
      $('e-instr').textContent = '核验通过';
      $('e-sub').textContent = '填写工号姓名后保存';
      $('e-bar').style.width = '100%';
      refreshSaveBtn();
    } catch (e) {
      $('e-instr').textContent = '核验未通过';
      $('e-sub').textContent = e.message || String(e);
      toast(e.message || '核验失败');
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------------------------------------------------- 上传照片录入 */

  async function onPhotoPicked(file) {
    if (!file) return;
    const prev = $('photoPrev');
    const setMsg = (t) => {
      prev.className = 'photo-prev';
      prev.style.backgroundImage = '';
      prev.textContent = t;
    };

    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext === 'heic' || ext === 'heif') {
      return setMsg('iPhone 的 HEIC 格式浏览器读不了。请先在手机上把照片通过微信发给自己，另存为 JPG 再上传');
    }
    if (!/^image\//.test(file.type) && !/^(jpe?g|png|webp|bmp)$/.test(ext)) {
      return setMsg('这不是图片文件，请选择 JPG / PNG 格式的照片');
    }

    setMsg('正在识别人脸，请稍候…');
    pending = null;
    refreshSaveBtn();

    try {
      // 模型没加载完时先提示，避免误以为卡死
      if (!window.__modelsReady) {
        setMsg('首次使用需加载人脸模型，请稍候…');
      }
      await LivenessModels.loadModels();
      window.__modelsReady = true;

      const canvas = await loadImageCanvas(file);
      const res = await detectFace(canvas);

      if (!res) {
        setMsg('未检测到人脸。请换一张清晰的正脸照，脸部不要太小、不要侧脸或遮挡');
        return;
      }

      // 裁出人脸做头像，同时把特征交给服务端
      const thumb = cropFace(canvas, res.detection.box);
      prev.className = 'photo-prev has-img';
      prev.style.backgroundImage = `url(${thumb})`;
      prev.textContent = '';

      pending = { method: 'photo', descriptor: Array.from(res.descriptor), photo: thumb };
      $('riskAck').checked = false;
      refreshSaveBtn();
      toast('已识别人脸，勾选下方确认后保存');
    } catch (e) {
      setMsg('处理失败：' + (e.message || e));
    }
  }

  /** 读图并归一化：处理 EXIF 方向、限制尺寸，统一转成 canvas 交给检测 */
  async function loadImageCanvas(file) {
    let src = null;
    let w = 0;
    let h = 0;

    if (window.createImageBitmap) {
      try {
        src = await createImageBitmap(file, { imageOrientation: 'from-image' });
        w = src.width;
        h = src.height;
      } catch (e) {
        src = null;
      }
    }
    if (!src) {
      src = await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          resolve(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          reject(new Error('图片无法读取，可能是 HEIC 等浏览器不支持的格式'));
        };
        img.src = url;
      });
      w = src.width;
      h = src.height;
    }

    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    if (src.close) src.close();
    return c;
  }

  /** 多个尺度依次尝试：远照/小脸用大 inputSize 才检得到 */
  async function detectFace(canvas) {
    const fa = window.faceapi;
    for (const size of [416, 608, 320]) {
      const r = await fa
        .detectSingleFace(canvas, new fa.TinyFaceDetectorOptions({ inputSize: size, scoreThreshold: 0.3 }))
        .withFaceLandmarks()
        .withFaceDescriptor();
      if (r) return r;
    }
    return null;
  }

  /** 按检测框裁出方形头像 */
  function cropFace(canvas, box) {
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const side = Math.max(box.width, box.height) * 1.7;
    const sx = Math.max(0, cx - side / 2);
    const sy = Math.max(0, cy - side / 2);
    const size = Math.min(side, canvas.width - sx, canvas.height - sy);
    const out = document.createElement('canvas');
    out.width = 260;
    out.height = 260;
    out.getContext('2d').drawImage(canvas, sx, sy, size, size, 0, 0, 260, 260);
    return out.toDataURL('image/jpeg', 0.85);
  }

  /* ---------------------------------------------------------------- 保存 */

  async function savePerson() {
    const empNo = $('m-empNo').value.trim();
    const name = $('m-name').value.trim();
    const dept = $('m-dept').value.trim();
    const phone = $('m-phone').value.trim();
    if (!empNo || !name) return toast('工号和姓名必填');

    try {
      if (pending && pending.descriptor) {
        if (pending.method === 'photo' && !$('riskAck').checked) {
          return toast('请确认照片录入风险后再保存');
        }
        await api('/api/enroll', {
          method: 'POST',
          body: {
            empNo,
            name,
            dept,
            phone,
            method: pending.method,
            faceDescriptor: pending.descriptor,
            photo: pending.photo,
            sessionId: pending.sessionId,
            evidence: pending.evidence,
            confirmRisk: pending.method === 'photo' ? true : undefined,
          },
        });
        toast(editing ? '已更新人脸与资料' : '已新增人员');
      } else if (editing) {
        await api('/api/employees/' + encodeURIComponent(editing.empNo), {
          method: 'PUT',
          body: { name, dept, phone },
        });
        toast('资料已更新');
      } else {
        return toast('请先完成人脸采集');
      }
      closeModal();
      loadStaff();
    } catch (e) {
      toast(e.message);
    }
  }

  /* ------------------------------------------------------------ 打卡地址 */

  async function loadFences() {
    try {
      fences = await api('/api/admin/fences');
      renderFences();
    } catch (e) {
      toast(e.message);
    }
  }

  function renderFences() {
    if (!fences.length) {
      $('fenceList').innerHTML = '<li class="empty">还没有打卡地址，请在下方的表单里添加</li>';
      return;
    }
    $('fenceList').innerHTML = fences
      .map(
        (f) => `<li data-id="${esc(f.id)}">
        <div style="flex:1">
          <div class="who">${esc(f.name)}</div>
          <div class="meta">${Number(f.lat).toFixed(6)}, ${Number(f.lng).toFixed(6)} · 半径 ${f.radius} 米</div>
        </div>
        <div class="acts">
          <button class="edit">编辑</button>
          <button class="del">删除</button>
        </div>
      </li>`
      )
      .join('');

    $('fenceList').querySelectorAll('li[data-id]').forEach((li) => {
      const f = fences.find((x) => x.id === li.dataset.id);
      li.querySelector('.edit').addEventListener('click', () => {
        $('fenceFormTitle').textContent = '编辑打卡地址';
        $('f-name').value = f.name;
        $('f-lat').value = f.lat;
        $('f-lng').value = f.lng;
        $('f-radius').value = f.radius;
        $('f-save').dataset.id = f.id;
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
      li.querySelector('.del').addEventListener('click', async () => {
        if (!confirm(`确认删除打卡地址「${f.name}」？`)) return;
        try {
          fences = (await api('/api/admin/fences/' + encodeURIComponent(f.id), { method: 'DELETE' })).fences;
          renderFences();
          toast('已删除');
        } catch (e) {
          toast(e.message);
        }
      });
    });
  }

  async function saveFence() {
    const body = {
      name: $('f-name').value.trim() || '打卡点',
      lat: $('f-lat').value.trim(),
      lng: $('f-lng').value.trim(),
      radius: Number($('f-radius').value) || 300,
    };
    if (body.lat === '' || body.lng === '') return toast('请填写经纬度，或点「用当前位置填充」');
    if ($('f-save').dataset.id) body.id = $('f-save').dataset.id;
    try {
      fences = (await api('/api/admin/fences', { method: 'POST', body })).fences;
      renderFences();
      $('f-name').value = '';
      $('f-lat').value = '';
      $('f-lng').value = '';
      $('f-radius').value = '';
      delete $('f-save').dataset.id;
      $('fenceFormTitle').textContent = '新增打卡地址';
      toast('已保存');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ------------------------------------------------------------ 服务器时间 */

  async function loadServerTime() {
    try {
      const d = await fetch('/api/time').then((r) => r.json());
      const drift = Math.round((Date.now() - d.ts) / 1000);
      let txt = `服务器时间：${d.server}（${d.weekday}，${d.tz}）`;
      if (Math.abs(drift) > 120) {
        txt += `　⚠ 与这台电脑相差 ${Math.abs(drift)} 秒，请检查电脑时钟`;
      }
      $('serverTime').textContent = txt;
    } catch (e) {
      $('serverTime').textContent = '服务器时间获取失败';
    }
  }

  /* ------------------------------------------------------------ 系统设置 */

  async function loadSystem() {
    try {
      cfg = await api('/api/admin/config');
      $('c-company').value = cfg.company || '';
      $('s-require').checked = !!cfg.requireGeo;
      $('s-acc').value = cfg.maxAccuracy || 80;
      renderWeekPicker(Array.isArray(cfg.workDays) && cfg.workDays.length ? cfg.workDays : [1, 2, 3, 4]);
      $('s-enforce').checked = !!cfg.enforceWorkDays;
      $('s-warn').value = cfg.warnThreshold || 3;
      const admins = await api('/api/admins');
      $('adminList').innerHTML = admins
        .map(
          (a) => `<li data-id="${esc(a.id)}">
          <div style="flex:1">
            <div class="who">${esc(a.name)} <span class="meta">${esc(a.username)}</span>${
            me && a.id === me.id ? '<span class="tag in">当前</span>' : ''
          }</div>
            <div class="meta">${a.lastLogin ? '上次登录 ' + fmtTime(a.lastLogin) : '尚未登录'}</div>
          </div>
          ${me && a.id === me.id ? '' : '<button class="del">删除</button>'}
        </li>`
        )
        .join('');

      $('adminList').querySelectorAll('.del').forEach((b) => {
        b.addEventListener('click', async () => {
          const id = b.closest('li').dataset.id;
          if (!confirm('确认删除该管理员？')) return;
          try {
            await api('/api/admins/' + encodeURIComponent(id), { method: 'DELETE' });
            loadSystem();
            toast('已删除');
          } catch (e) {
            toast(e.message);
          }
        });
      });
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------------------------------------------------------------- 记录 */

  const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  /** 本地日期 YYYY-MM-DD（不能用 toISOString，那是 UTC，北京 0~8 点会差一天） */
  function ymd(d) {
    const p = (n) => String(n).padStart(2, '0');
    const x = d || new Date();
    return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
  }

  /** 统一按北京时间显示，避免跟随电脑时区漂移 */
  function fmtTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  /** 前端算周期区间，仅用于展示与传参，实际统计仍在服务端 */
  function periodRange(period, dateStr) {
    const p = (n) => String(n).padStart(2, '0');
    const fmt = (x) => `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
    const base = dateStr || ymd();
    const d = new Date(base + 'T00:00:00');
    if (period === 'week') {
      const wd = d.getDay();
      const offset = wd === 0 ? -6 : 1 - wd;
      const start = new Date(d);
      start.setDate(d.getDate() + offset);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      return { start: fmt(start), end: fmt(end) };
    }
    if (period === 'month') {
      return { start: fmt(new Date(d.getFullYear(), d.getMonth(), 1)), end: fmt(new Date(d.getFullYear(), d.getMonth() + 1, 0)) };
    }
    return { start: base, end: base };
  }

  function refreshRangeHint() {
    const { start, end } = periodRange($('r-period').value || 'day', $('r-date').value);
    const wd = WEEK_CN[new Date(start + 'T00:00:00').getDay()];
    $('r-range').textContent =
      start === end ? `统计区间：${start}（${wd}）` : `统计区间：${start} ~ ${end}`;
    return { start, end };
  }

  async function loadRecords() {
    try {
      const { start, end } = refreshRangeHint();
      const list = await api(`/api/records?limit=500&start=${start}&end=${end}`);
      if (!list.length) {
        $('recList').innerHTML = '<li class="empty">该区间暂无打卡记录</li>';
        return;
      }
      $('recList').innerHTML = list
        .map((r) => {
          const badge = `<span class="tag ${r.type}">${r.type === 'in' ? '上班' : '下班'}</span>`;
          const thumb =
            r.shots && r.shots[0]
              ? `<img class="thumb" src="/shots/${encodeURIComponent(r.shots[0])}?token=${encodeURIComponent(token)}" alt="">`
              : `<div class="thumb"></div>`;
          return `<li>
            ${thumb}
            <div style="flex:1">
              <div class="who">${esc(r.name)} ${badge}</div>
              <div class="line2">${r.date} ${r.time} · ${r.fence ? esc(r.fence) : '无打卡点'}${
            r.distance == null ? '' : ' · ' + r.distance + ' 米'
          }</div>
            </div>
          </li>`;
        })
        .join('');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------------------------------------------------------------- 请假 */

  let leaves = [];

  async function loadLeaves() {
    try {
      const status = $('lv-status').value;
      leaves = await api('/api/leaves' + (status ? '?status=' + status : ''));
      renderLeaves();
    } catch (e) {
      toast(e.message);
    }
  }

  function renderLeaves() {
    if (!leaves.length) {
      $('leaveList').innerHTML = '<li class="empty">没有请假申请</li>';
      return;
    }
    const stCn = { pending: '待审批', approved: '已通过', rejected: '已驳回' };
    const cls = { pending: '', approved: 'ok', rejected: 'bad' };
    $('leaveList').innerHTML = leaves
      .map(
        (l) => `<li data-id="${esc(l.id)}">
        <div style="flex:1">
          <div class="who">${esc(l.name)} <span class="meta">${esc(l.empNo)}</span>
            <span class="tag ${cls[l.status] || ''}">${stCn[l.status] || l.status}</span>
          </div>
          <div class="leave-dates">${esc(l.type)} · ${l.startDate}${
          l.startDate === l.endDate ? '' : ' ~ ' + l.endDate
        } · ${l.days} 天</div>
          ${l.reason ? `<div class="leave-dates">事由：${esc(l.reason)}</div>` : ''}
        </div>
        ${
          l.status === 'pending'
            ? '<div class="review-btns"><button class="ok">通过</button><button class="no">驳回</button></div>'
            : ''
        }
      </li>`
      )
      .join('');

    $('leaveList').querySelectorAll('li[data-id]').forEach((li) => {
      const id = li.dataset.id;
      const okBtn = li.querySelector('.ok');
      const noBtn = li.querySelector('.no');
      if (okBtn) okBtn.addEventListener('click', () => reviewLeave(id, 'approved'));
      if (noBtn) noBtn.addEventListener('click', () => reviewLeave(id, 'rejected'));
    });
  }

  async function reviewLeave(id, status) {
    try {
      await api('/api/leaves/' + encodeURIComponent(id) + '/review', { method: 'POST', body: { status } });
      toast(status === 'approved' ? '已通过' : '已驳回');
      loadLeaves();
      loadAlerts();
    } catch (e) {
      toast(e.message);
    }
  }

  /* ------------------------------------------------------------ 异常提醒 */

  let alertSig = '';
  let alertMonth = '';
  async function loadAlerts() {
    try {
      const d = await api('/api/admin/alerts');
      if (!d.count || d.dismissed) {
        $('alertBox').hidden = true;
        return;
      }
      $('alertBox').hidden = false;
      alertSig = d.sig || '';
      alertMonth = d.month || '';
      const parts = [];
      if (d.leaveCount) parts.push(`${d.leaveCount} 人请假`);
      if (d.absentCount) parts.push(`${d.absentCount} 人缺勤`);
      $('alertTitle').textContent = `${d.month} 月 ${parts.join('、')}达到 ${d.threshold} 天，请关注`;
      $('alertList').innerHTML = d.rows
        .map((r) => {
          const tags = [];
          if (r.leaveDays) tags.push(`请假 ${r.leaveDays} 天`);
          if (r.absentDays) tags.push(`缺勤 ${r.absentDays} 天`);
          const dates = r.absentDays && r.absentDates && r.absentDates.length
            ? `<span class="alert-dates">${esc(r.absentDates.join('、'))}</span>`
            : '';
          return `<li><b>${esc(r.name)}（${esc(r.empNo)}）</b><span>${tags.join(' · ')}${dates}</span></li>`;
        })
        .join('');
    } catch (e) {
      /* 提醒失败不影响主流程 */
    }
  }

  /* ---------------------------------------------------------------- 绑定 */

  $('lgBtn').addEventListener('click', doLogin);
  $('lgPass').addEventListener('keydown', (e) => e.key === 'Enter' && doLogin());
  $('npBtn').addEventListener('click', submitNewPassword);
  $('alertDismiss').addEventListener('click', async () => {
    try {
      await api('/api/admin/alerts/dismiss', {
        method: 'POST',
        body: { month: alertMonth, sig: alertSig },
      });
      $('alertBox').hidden = true;
      toast('已忽略，数据变化后会重新提醒');
    } catch (e) {
      toast(e.message);
    }
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b === btn));
      const map = {
        staff: 'tabStaff',
        leave: 'tabLeave',
        site: 'tabSite',
        records: 'tabRecords',
        system: 'tabSystem',
      };
      Object.keys(map).forEach((k) => ($(map[k]).hidden = k !== btn.dataset.tab));
      const tab = btn.dataset.tab;
      if (tab === 'records') loadRecords();
      if (tab === 'leave') {
        loadLeaves();
        loadAlerts();
      }
    });
  });

  $('btnAdd').addEventListener('click', () => openModal(null));
  $('m-close').addEventListener('click', closeModal);
  $('m-cancel').addEventListener('click', closeModal);
  $('m-save').addEventListener('click', savePerson);
  $('e-start').addEventListener('click', runCapture);
  $('modal').addEventListener('click', (e) => e.target === $('modal') && closeModal());

  document.querySelectorAll('#methodTabs button').forEach((b) =>
    b.addEventListener('click', () => setMethod(b.dataset.m))
  );

  $('photoFile').addEventListener('change', (e) => onPhotoPicked(e.target.files[0]));

  /* 拖拽 / 粘贴图片：电脑上比点文件夹方便 */
  const uploader = document.querySelector('.uploader');
  if (uploader) {
    ['dragenter', 'dragover'].forEach((ev) =>
      uploader.addEventListener(ev, (e) => {
        e.preventDefault();
        uploader.classList.add('drag');
      })
    );
    ['dragleave', 'drop'].forEach((ev) =>
      uploader.addEventListener(ev, (e) => {
        e.preventDefault();
        uploader.classList.remove('drag');
      })
    );
    uploader.addEventListener('drop', (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) onPhotoPicked(f);
    });
  }
  document.addEventListener('paste', (e) => {
    if ($('modal').hidden) return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.type && it.type.indexOf('image/') === 0) {
        const f = it.getAsFile();
        if (f) {
          onPhotoPicked(f);
          e.preventDefault();
        }
        break;
      }
    }
  });
  $('riskAck').addEventListener('change', refreshSaveBtn);

  $('m-empNo').addEventListener('input', refreshSaveBtn);
  $('m-name').addEventListener('input', refreshSaveBtn);

  let kwTimer = null;
  $('s-kw').addEventListener('input', () => {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(loadStaff, 260);
  });

  $('f-save').addEventListener('click', saveFence);

  // 从地图 App 粘贴坐标：兼容「纬度,经度」和「经度,纬度」两种顺序
  $('f-parse').addEventListener('click', () => {
    const raw = $('f-paste').value.trim();
    if (!raw) return toast('先粘贴一段坐标');
    const nums = raw.match(/-?\d{1,3}(?:\.\d+)?/g) || [];
    if (nums.length < 2) return toast('没识别出两个数字，格式如 31.2304, 121.4737');

    let a = parseFloat(nums[0]);
    let b = parseFloat(nums[1]);
    let lat;
    let lng;
    // 纬度绝对值不会超过 90，超过的一定是经度（高德/腾讯默认「经度,纬度」）
    if (Math.abs(a) > 90 && Math.abs(b) <= 90) {
      lng = a;
      lat = b;
    } else {
      lat = a;
      lng = b;
    }
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return toast('坐标数值超出范围，请检查');
    }
    $('f-lat').value = lat.toFixed(6);
    $('f-lng').value = lng.toFixed(6);
    $('f-paste').value = '';
    toast(`已识别：纬度 ${lat.toFixed(6)}，经度 ${lng.toFixed(6)}`);
  });

  $('f-here').addEventListener('click', () => {
    if (!navigator.geolocation) return toast('当前浏览器不支持定位');
    if (!window.isSecureContext) {
      return toast('HTTP 页面无法定位，请改用 HTTPS 地址，或用上面的「粘贴坐标」');
    }
    toast('正在定位…');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        $('f-lat').value = p.coords.latitude.toFixed(6);
        $('f-lng').value = p.coords.longitude.toFixed(6);
        if (!$('f-radius').value) $('f-radius').value = 300;
        toast(`已填入当前位置（±${Math.round(p.coords.accuracy)} 米）`);
      },
      (e) => toast('定位失败：' + e.message),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  });

  $('s-save').addEventListener('click', async () => {
    try {
      await api('/api/admin/config', {
        method: 'POST',
        body: { requireGeo: $('s-require').checked, maxAccuracy: Number($('s-acc').value) || 80 },
      });
      toast('已保存');
    } catch (e) {
      toast(e.message);
    }
  });

  $('c-save').addEventListener('click', async () => {
    try {
      await api('/api/admin/config', { method: 'POST', body: { company: $('c-company').value.trim() } });
      toast('已保存');
    } catch (e) {
      toast(e.message);
    }
  });

  $('a-add').addEventListener('click', async () => {
    const username = $('a-user').value.trim();
    const password = $('a-pass').value;
    if (!username || !password) return toast('请填写账号和密码');
    try {
      await api('/api/admins', { method: 'POST', body: { username, password } });
      $('a-user').value = '';
      $('a-pass').value = '';
      loadSystem();
      toast('管理员已添加');
    } catch (e) {
      toast(e.message);
    }
  });

  $('p-save').addEventListener('click', async () => {
    const oldPassword = $('p-old').value;
    const newPassword = $('p-new').value;
    if (newPassword.length < 6) return toast('新密码至少 6 位');
    try {
      await api('/api/admin/password', { method: 'POST', body: { oldPassword, newPassword } });
      // 会话已失效，用新密码重新登录保持在线
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: me.username, password: newPassword }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      token = d.token;
      me = d.admin;
      localStorage.setItem(KEY, token);
      $('p-old').value = '';
      $('p-new').value = '';
      toast('密码已修改');
    } catch (e) {
      toast(e.message);
    }
  });

  $('logoutBtn').addEventListener('click', () => doLogout(false));

  /* 记录 / 导出 */
  const today = ymd();
  $('r-date').value = today;
  $('lv-date').value = today;

  $('r-period').addEventListener('change', loadRecords);
  $('r-date').addEventListener('change', loadRecords);

  function download(url) {
    window.open(url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token), '_blank');
  }

  $('r-exp-att').addEventListener('click', () => {
    const p = $('r-period').value;
    download(`/api/export/attendance?period=${p}&date=${$('r-date').value}`);
  });

  $('r-exp-leave').addEventListener('click', () => {
    const p = $('r-period').value;
    download(`/api/export/leaves?period=${p}&date=${$('r-date').value}`);
  });

  /* 请假 */
  $('lv-status').addEventListener('change', loadLeaves);

  $('lv-export').addEventListener('click', () => download('/api/export/leaves?period=all'));

  $('lv-export2').addEventListener('click', () => {
    const p = $('lv-period').value;
    download(`/api/export/leaves?period=${p}&date=${$('lv-date').value}`);
  });

  /* 考勤规则 */
  const WEEK_DAYS = [
    { d: 1, t: '一' },
    { d: 2, t: '二' },
    { d: 3, t: '三' },
    { d: 4, t: '四' },
    { d: 5, t: '五' },
    { d: 6, t: '六' },
    { d: 0, t: '日' },
  ];

  function renderWeekPicker(selected) {
    $('wdPicker').innerHTML = WEEK_DAYS.map(
      (w) => `<button type="button" data-d="${w.d}" class="${selected.includes(w.d) ? 'on' : ''}">周${w.t}</button>`
    ).join('');
    $('wdPicker').querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => b.classList.toggle('on'));
    });
  }

  function pickedWeekdays() {
    return [...$('wdPicker').querySelectorAll('button.on')].map((b) => Number(b.dataset.d));
  }

  $('s-rule-save').addEventListener('click', async () => {
    const workDays = pickedWeekdays();
    if (!workDays.length) return toast('至少选择一个上班日');
    try {
      await api('/api/admin/config', {
        method: 'POST',
        body: {
          workDays,
          enforceWorkDays: $('s-enforce').checked,
          warnThreshold: Number($('s-warn').value) || 3,
        },
      });
      toast('考勤规则已保存');
      loadAlerts();
    } catch (e) {
      toast(e.message);
    }
  });

  /* ---------------------------------------------------------------- 启动 */

  (async function boot() {
    if (!token) return show('loginView');
    try {
      const r = await api('/api/me');
      me = r.admin;
      if (r.admin && r.admin.mustChangePassword) {
        // 旧会话但未改密，要求改密（需要原密码，这里引导重新登录）
        doLogout(true);
        toast('请重新登录并修改初始密码');
        return;
      }
      enterApp();
    } catch (e) {
      show('loginView');
    }
  })();
})();
