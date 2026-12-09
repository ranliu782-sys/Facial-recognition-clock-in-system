'use strict';

const express = require('express');
const compression = require('compression');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const store = require('./lib/store');
const geoLib = require('./lib/geo');
const verify = require('./lib/verify');
const auth = require('./lib/auth');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const CERTS = path.join(ROOT, 'certs');

/* ------------------------------------------------------------------ 配置 */

const DEFAULT_CONFIG = {
  siteName: '实人打卡',
  company: '公司',
  port: 8099,
  httpsPort: 8443,
  host: '0.0.0.0',
  adminToken: '',
  fences: [], // [{ id, name, lat, lng, radius }]
  requireGeo: true,
  maxAccuracy: 80,
  // 上班日：0=周日 1=周一 … 6=周六。默认周一到周四，其余时间不用打卡
  workDays: [1, 2, 3, 4],
  enforceWorkDays: true,
  // 请假 + 缺勤合计达到该次数，在管理端提示
  warnThreshold: 3,
  // 已忽略的提醒：{ "2026-12": "签名" }，签名一致则不再提示，数据变化后自动重现
  alertsDismissed: {},
  thresholds: {
    matchDistance: 0.58,
    identifyDistance: 0.52,
    minMotion: 0.0025,
    minSharpness: 12,
    minDepthScore: 0.4,
    maxScreenRisk: 0.8,
    minFaceRatio: 0.1,
    maxFaceRatio: 0.9,
    maxSpeedKmh: 200,
  },
};

// 兼容旧版单打卡点配置
function migrateFences(c) {
  if (Array.isArray(c.fences) && c.fences.length) {
    return c.fences.map((f) => ({
      id: f.id || crypto.randomBytes(3).toString('hex'),
      name: f.name || '打卡点',
      lat: f.lat == null || f.lat === '' ? null : Number(f.lat),
      lng: f.lng == null || f.lng === '' ? null : Number(f.lng),
      radius: Number(f.radius) || 300,
    }));
  }
  if (c.fence && c.fence.lat != null && c.fence.lat !== '') {
    return [{
      id: crypto.randomBytes(3).toString('hex'),
      name: c.fence.name || '办公点',
      lat: Number(c.fence.lat),
      lng: Number(c.fence.lng),
      radius: Number(c.fence.radius) || 300,
    }];
  }
  return [];
}

function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    raw = {};
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...raw,
    thresholds: { ...DEFAULT_CONFIG.thresholds, ...(raw.thresholds || {}) },
  };
  merged.fences = migrateFences(raw);
  delete merged.fence;
  delete merged.punchWindow;

  if (!merged.adminToken) {
    merged.adminToken = 'adm_' + crypto.randomBytes(9).toString('hex');
    console.log('\n[初始化] 已生成接口口令 adminToken =', merged.adminToken, '（供脚本调用，非登录密码）');
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

const cfg = loadConfig();
auth.ensureDefaultAdmin();

/* -------------------------------------------------------- 挑战会话（内存） */

const challenges = new Map(); // sessionId -> { seq, createdAt, used }
const CHALLENGE_TTL = 10 * 60 * 1000; // 放宽单步限时后，会话有效期同步放宽，避免做动作做到过期

// 随机抽取 3 个不重复的动作，顺序也随机 —— 预录视频无法预知题目
/*
 * 已按实测反馈移除「眨眼」和「靠近屏幕」：
 *   - 眨眼只持续 100~150ms，手机端帧率不够时容易整帧漏检
 *   - 靠近屏幕在固定工位用起来别扭
 * 剩下的动作里，「张嘴」是平面照片唯一无法伪造的（照片打不开嘴），
 * 所以固定包含它，另外两个从转头/点头里随机，顺序也随机。
 */
const STEP_POOL = ['mouth', 'turn_left', 'turn_right', 'nod'];
const REQUIRED_STEP = 'mouth';
const STEP_COUNT = 3;

function newChallenge() {
  const pool = STEP_POOL.filter((s) => s !== REQUIRED_STEP);
  const seq = [REQUIRED_STEP];
  while (seq.length < STEP_COUNT && pool.length) {
    seq.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  // 打乱顺序，预录视频无法预知
  for (let i = seq.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [seq[i], seq[j]] = [seq[j], seq[i]];
  }
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  challenges.set(sessionId, { seq, createdAt: now, used: false });
  for (const [k, v] of challenges) if (now - v.createdAt > CHALLENGE_TTL) challenges.delete(k);
  return { sessionId, seq, expiresIn: CHALLENGE_TTL };
}

/* ---------------------------------------------------------------- 工具函数 */

function getEmployees() {
  return store.read('employees.json', []);
}

function publicFences() {
  return cfg.fences.map((f) => ({ id: f.id, name: f.name, lat: f.lat, lng: f.lng, radius: f.radius }));
}

function publicConfig() {
  const now = new Date();
  return {
    siteName: cfg.siteName,
    company: cfg.company,
    requireGeo: cfg.requireGeo,
    maxAccuracy: cfg.maxAccuracy,
    fences: publicFences(),
    workDays: cfg.workDays,
    enforceWorkDays: cfg.enforceWorkDays,
    // 工作日判断一律以服务器时间为准，避免客户端时钟/时区错误导致误判休息日
    todayDate: todayStr(now),
    todayWeekday: WEEKDAY_CN[now.getDay()],
    todayWorkDay: isWorkDay(todayStr(now)),
  };
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function timeStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 把 ISO 时间统一转成北京时间字符串（导出用，不受浏览器/服务器时区影响） */
function fmtLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d
    .toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    .replace(/\//g, '-');
}

/* ------------------------------------------------------------ 日期工具 */

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function parseDate(s) {
  // 统一按本地时区解析 YYYY-MM-DD，避免 new Date('2026-12-07') 被当成 UTC
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function addDays(s, n) {
  const d = parseDate(s);
  if (!d) return null;
  d.setDate(d.getDate() + n);
  return todayStr(d);
}

function weekdayOf(s) {
  const d = parseDate(s);
  return d ? d.getDay() : -1;
}

function isWorkDay(s) {
  const days = Array.isArray(cfg.workDays) && cfg.workDays.length ? cfg.workDays : [1, 2, 3, 4];
  return days.includes(weekdayOf(s));
}

/** 把 日/周/月 换算成起止日期 */
function periodRange(period, dateStr) {
  const base = parseDate(dateStr) ? dateStr : todayStr();
  if (period === 'week') {
    const wd = weekdayOf(base); // 0=周日
    const offset = wd === 0 ? -6 : 1 - wd; // 归到本周一
    const start = addDays(base, offset);
    return { start, end: addDays(start, 6) };
  }
  if (period === 'month') {
    const d = parseDate(base);
    const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    return { start, end: todayStr(last) };
  }
  return { start: base, end: base }; // day
}

/** 区间内所有上班日 */
function workDatesBetween(start, end) {
  const out = [];
  let cur = start;
  let guard = 0;
  while (cur && cur <= end && guard++ < 400) {
    if (isWorkDay(cur)) out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(xf) ? xf[0] : xf || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  return ip.replace('::ffff:', '');
}

function saveFrames(frames, recordId) {
  const files = [];
  if (!Array.isArray(frames)) return files;
  frames.slice(0, 6).forEach((f, i) => {
    if (typeof f !== 'string') return;
    const m = f.match(/^data:image\/(jpeg|png);base64,(.+)$/);
    if (!m) return;
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length < 800 || buf.length > 1.5 * 1024 * 1024) return;
    const name = `${recordId}_${i}.${m[1] === 'png' ? 'png' : 'jpg'}`;
    fs.writeFileSync(path.join(store.SHOTS, name), buf);
    files.push(name);
  });
  return files;
}

function savePhoto(dataUrl, empNo) {
  if (typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:image\/(jpeg|png);base64,(.+)$/);
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 500 || buf.length > 3 * 1024 * 1024) return null;
  const safe = String(empNo).replace(/[^\w-]/g, '_');
  const name = `emp_${safe}_${Date.now()}.${m[1] === 'png' ? 'png' : 'jpg'}`;
  fs.writeFileSync(path.join(store.PHOTOS, name), buf);
  return name;
}

function dropPhoto(name) {
  if (!name) return;
  try {
    fs.unlinkSync(path.join(store.PHOTOS, path.basename(name)));
  } catch (e) {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------------ 应用 */

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));
// 全站 gzip：模型 7MB→5.2MB，JS 660KB→158KB，对 1Mbps 带宽是硬需求
// 模型分片是 application/octet-stream，默认被跳过，这里强制压缩
app.use(
  compression({
    threshold: 512,
    level: 6,
    filter: (req, res) => {
      const ct = res.getHeader('Content-Type') || '';
      if (/octet-stream/.test(String(ct))) return true;
      return compression.filter(req, res);
    },
  })
);
app.use('/js/models', express.static(path.join(ROOT, 'public', 'js', 'models'), { maxAge: '30d' }));

// 给首页脚本加基于文件修改时间的版本号，彻底避免微信/手机浏览器缓存旧的
// geo.js / app.js 导致「GeoLocator is not defined」这类版本错配。
// 每次部署文件变化 → 版本号变化 → 浏览器必然重新下载。
function scriptVersion() {
  const files = [
    'public/js/geo.js',
    'public/js/app.js',
    'public/js/liveness.js',
    'public/js/admin.js',
    'public/css/style.css',
  ];
  let v = 0;
  for (const f of files) {
    try { v = Math.max(v, fs.statSync(path.join(ROOT, f)).mtimeMs); } catch (_) {}
  }
  return String(Math.floor(v));
}
const INDEX_HTML = path.join(ROOT, 'public', 'index.html');
app.get('/', (req, res, next) => {
  try {
    let html = fs.readFileSync(INDEX_HTML, 'utf8');
    const v = scriptVersion();
    html = html.replace(
      /(src|href)="(\/(?:js|css)\/[^"?]+?)(\.(?:js|css))"/g,
      `$1="$2$3?v=${v}"`
    );
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.type('html').send(html);
  } catch (e) {
    next(e);
  }
});
app.use(express.static(path.join(ROOT, 'public'), { maxAge: 0, index: 'index.html' }));

/** 取请求里的管理员会话：Authorization / 查询参数 / 旧口令 */
function resolveAdmin(req) {
  const h = req.headers.authorization || '';
  let token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) token = String(req.query.token || req.query.t || '');
  if (!token) token = String(req.headers['x-admin-token'] || '');

  const session = auth.getSession(token);
  if (session) {
    const admin = auth.getAdminById(session.adminId);
    return admin ? { admin, token, via: 'session' } : { admin: null };
  }
  if (token && token === cfg.adminToken) return { admin: null, token, via: 'legacy' };
  return { admin: null };
}

function requireAdmin(req, res, next) {
  const r = resolveAdmin(req);
  if (!r.via) return res.status(401).json({ error: '登录已失效，请重新登录' });
  req.authToken = r.token;
  req.admin = r.admin;
  next();
}

/* ------------------------------------------------------------- 登录相关 */

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const r = auth.login(username, password);
  if (!r) return res.status(401).json({ error: '账号或密码不正确' });
  res.json(r);
});

app.post('/api/logout', requireAdmin, (req, res) => {
  auth.logout(req.authToken);
  res.json({ ok: true });
});

app.get('/api/me', requireAdmin, (req, res) => {
  res.json({
    admin: req.admin ? auth.publicAdmin(req.admin) : { name: '接口调用', role: 'api' },
    legacy: !req.admin,
  });
});

app.post('/api/admin/password', requireAdmin, (req, res) => {
  if (!req.admin) return res.status(400).json({ error: '接口口令模式不能在此修改密码' });
  const { oldPassword, newPassword } = req.body || {};
  const r = auth.changePassword(req.admin.id, oldPassword, newPassword);
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ ok: true, relogin: true });
});

/* ---- 管理员账号管理 ---- */
app.get('/api/admins', requireAdmin, (req, res) => {
  res.json(auth.listAdmins());
});

app.post('/api/admins', requireAdmin, (req, res) => {
  const r = auth.saveAdmin(req.body || {});
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ ok: true, admins: auth.listAdmins() });
});

app.delete('/api/admins/:id', requireAdmin, (req, res) => {
  const r = auth.removeAdmin(req.params.id, req.admin && req.admin.id);
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ ok: true });
});

/* ------------------------------------------------------------- 打卡相关 */

app.get('/api/config', (req, res) => res.json(publicConfig()));

/** 服务器时间：排查时区/时钟问题用 */
app.get('/api/time', (req, res) => {
  const now = new Date();
  res.json({
    ts: now.getTime(),
    server: fmtLocal(now.toISOString()),
    date: todayStr(now),
    weekday: WEEKDAY_CN[now.getDay()],
    tz: 'Asia/Shanghai (UTC+8)',
    workDay: isWorkDay(todayStr(now)),
  });
});

app.post('/api/challenge', (req, res) => res.json(newChallenge()));

app.post('/api/geo/check', (req, res) => {
  const geo = req.body && req.body.geo;
  const r = geoLib.verifyGeo({ geo, fences: cfg.fences, cfg, lastRecord: null, now: Date.now() });
  res.json({ ok: r.ok, distance: r.distance, fence: r.fence ? r.fence.name : null, checks: r.checks });
});

app.post('/api/punch', (req, res) => {
  const now = Date.now();
  const body = req.body || {};
  const { empNo, sessionId, faceDescriptor, faceDescriptors, evidence } = body;
  const geo = body.geo || {};
  // 前端可能上传多帧特征，统一按数组处理（单帧也兼容）
  const desc = Array.isArray(faceDescriptors) && faceDescriptors.length ? faceDescriptors : faceDescriptor;

  // 非上班日（默认周五~周日）不接受打卡
  const todayDate = todayStr();
  if (cfg.enforceWorkDays && !isWorkDay(todayDate)) {
    return res.status(400).json({
      ok: false,
      error: `今天是${WEEKDAY_CN[weekdayOf(todayDate)]}，不是打卡日`,
    });
  }

  // 1. 会话一次性
  const session = challenges.get(String(sessionId || ''));
  if (!session || session.used || now - session.createdAt > CHALLENGE_TTL) {
    return res.status(400).json({ ok: false, error: '检测会话已失效，请重新开始打卡' });
  }
  session.used = true;

  // 2. 活体（服务端判定）
  const live = verify.verifyLiveness({ evidence, session, cfg, now });

  // 3. 认人
  const employees = getEmployees();
  let employee = null;
  let matchCheck = null;

  if (empNo) {
    employee = employees.find((e) => e.empNo === String(empNo).trim());
    if (!employee) {
      return res.status(404).json({ ok: false, error: `工号 ${empNo} 尚未登记人脸，请先录入` });
    }
    const m = verify.matchOwner(desc, employee, cfg);
    matchCheck = m.check;
  } else {
    const r = verify.identify(desc, employees, cfg);
    employee = r.employee;
    if (!employee) {
      return res.status(404).json({ ok: false, error: '未识别到已登记人员，请输入工号或重新采集' });
    }
    matchCheck = {
      key: 'face_match',
      label: '人脸识别',
      ok: true,
      detail: `已识别为「${employee.name}」，差异 ${r.ranked[0].distance.toFixed(3)}`,
    };
  }

  // 4. 定位
  const records = store.read('records.json', []);
  const lastOfPerson = [...records].reverse().find((r) => r.empNo === employee.empNo);
  const geoRes = geoLib.verifyGeo({ geo, fences: cfg.fences, cfg, lastRecord: lastOfPerson, now });

  if (lastOfPerson && now - new Date(lastOfPerson.ts).getTime() < 60000) {
    return res.status(429).json({ ok: false, error: '打卡过于频繁，请 1 分钟后再试' });
  }

  // 5. 汇总
  const checks = [...live.checks, matchCheck, ...geoRes.checks];
  const ok = checks.filter((c) => !c.soft).every((c) => c.ok);

  // 6. 上班 / 下班
  const date = todayStr();
  const todayRecords = records.filter((r) => r.empNo === employee.empNo && r.date === date && r.status === 'ok');
  const type = todayRecords.length === 0 ? 'in' : 'out';

  const recordId = 'R' + now.toString(36) + crypto.randomBytes(2).toString('hex');
  const shots = ok ? saveFrames(evidence && evidence.frames, recordId) : [];

  const record = {
    id: recordId,
    ts: now,
    date,
    time: timeStr(),
    empNo: employee.empNo,
    name: employee.name,
    dept: employee.dept || '',
    type,
    status: ok ? 'ok' : 'rejected',
    fence: geoRes.fence ? geoRes.fence.name : null,
    geo: geoLib.validCoord(geo) ? { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy } : null,
    distance: geoRes.distance == null ? null : Math.round(geoRes.distance),
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 200),
    checks: checks.map((c) => ({ key: c.key, label: c.label, ok: c.ok, detail: c.detail, soft: !!c.soft })),
    shots,
    metrics: (evidence && evidence.metrics) || null,
  };

  store.appendRecord(record);
  res.json({
    ok,
    record: {
      id: record.id,
      name: record.name,
      empNo: record.empNo,
      type: record.type,
      date: record.date,
      time: record.time,
      distance: record.distance,
      fence: record.fence,
    },
    checks,
    message: ok ? '打卡成功' : '打卡未通过，请查看未通过项',
  });
});

/* ------------------------------------------------------------- 人员管理 */

function employeePublic(e) {
  return {
    empNo: e.empNo,
    name: e.name,
    dept: e.dept || '',
    phone: e.phone || '',
    enrollMethod: e.enrollMethod || 'camera',
    photo: e.photo || null,
    enrolledAt: e.enrolledAt,
    updatedAt: e.updatedAt || e.enrolledAt,
    hasFace: Array.isArray(e.descriptor) && e.descriptor.length === 128,
  };
}

app.get('/api/employees', requireAdmin, (req, res) => {
  const kw = String(req.query.kw || '').trim().toLowerCase();
  let list = getEmployees().map(employeePublic);
  if (kw) {
    list = list.filter(
      (e) =>
        e.empNo.toLowerCase().includes(kw) ||
        e.name.toLowerCase().includes(kw) ||
        (e.dept || '').toLowerCase().includes(kw)
    );
  }
  res.json(list);
});

/** 录入 / 更新人脸（摄像头活体 或 上传照片） */
app.post('/api/enroll', requireAdmin, (req, res) => {
  const b = req.body || {};
  const empNo = String(b.empNo || '').trim();
  const name = String(b.name || '').trim();
  const method = b.method === 'photo' ? 'photo' : 'camera';
  const now = Date.now();

  if (!empNo || !name) return res.status(400).json({ ok: false, error: '工号和姓名必填' });

  // 支持单帧或多帧特征，多帧时取第一帧建档（录入场景本身是活体通过后的稳定状态）
  const rawDesc =
    Array.isArray(b.faceDescriptors) && b.faceDescriptors.length ? b.faceDescriptors : b.faceDescriptor;
  const descriptor = Array.isArray(rawDesc) && Array.isArray(rawDesc[0]) ? rawDesc[0] : rawDesc;
  if (!Array.isArray(descriptor) || descriptor.length !== 128) {
    return res.status(400).json({ ok: false, error: '未获取到有效人脸特征' });
  }

  // 摄像头录入必须过活体；照片录入属于迁移手段，明确标记风险
  if (method === 'camera') {
    const session = challenges.get(String(b.sessionId || ''));
    if (!session || session.used || now - session.createdAt > CHALLENGE_TTL) {
      return res.status(400).json({ ok: false, error: '核验会话已失效，请重新核验' });
    }
    session.used = true;
    const live = verify.verifyLiveness({ evidence: b.evidence, session, cfg, now });
    if (!live.ok) {
      return res.status(400).json({ ok: false, error: '活体检测未通过，不能用照片建档', checks: live.checks });
    }
  } else if (!b.confirmRisk) {
    return res.status(400).json({ ok: false, error: '照片录入需确认风险后提交' });
  }

  const employees = getEmployees();
  const exist = employees.find((e) => e.empNo === empNo);
  const photo = savePhoto(b.photo, empNo);

  if (exist) {
    if (photo && exist.photo) dropPhoto(exist.photo);
    Object.assign(exist, {
      name,
      dept: b.dept != null ? String(b.dept) : exist.dept || '',
      phone: b.phone != null ? String(b.phone) : exist.phone || '',
      descriptor,
      photo: photo || exist.photo || null,
      enrollMethod: method,
      updatedAt: new Date().toISOString(),
    });
  } else {
    employees.push({
      empNo,
      name,
      dept: b.dept != null ? String(b.dept) : '',
      phone: b.phone != null ? String(b.phone) : '',
      descriptor,
      photo: photo || null,
      enrollMethod: method,
      enrolledAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  store.write('employees.json', employees);
  res.json({ ok: true, employee: { empNo, name }, replaced: !!exist, method });
});

/** 修改人员基本信息（不动人脸） */
app.put('/api/employees/:empNo', requireAdmin, (req, res) => {
  const list = getEmployees();
  const e = list.find((x) => x.empNo === req.params.empNo);
  if (!e) return res.status(404).json({ error: '人员不存在' });
  const b = req.body || {};
  if (b.name != null) e.name = String(b.name).trim() || e.name;
  if (b.dept != null) e.dept = String(b.dept).trim();
  if (b.phone != null) e.phone = String(b.phone).trim();
  e.updatedAt = new Date().toISOString();
  store.write('employees.json', list);
  res.json({ ok: true, employee: employeePublic(e) });
});

app.delete('/api/employees/:empNo', requireAdmin, (req, res) => {
  const list = getEmployees();
  const e = list.find((x) => x.empNo === req.params.empNo);
  if (e && e.photo) dropPhoto(e.photo);
  store.write('employees.json', list.filter((x) => x.empNo !== req.params.empNo));
  res.json({ ok: true });
});

/* ------------------------------------------------------------- 打卡点 */

app.get('/api/admin/fences', requireAdmin, (req, res) => res.json(cfg.fences));

app.post('/api/admin/fences', requireAdmin, (req, res) => {
  const b = req.body || {};
  const lat = b.lat == null || b.lat === '' ? null : Number(b.lat);
  const lng = b.lng == null || b.lng === '' ? null : Number(b.lng);
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: '请填写有效的经纬度' });
  }
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: '经纬度超出有效范围' });
  }
  const item = {
    id: b.id || crypto.randomBytes(3).toString('hex'),
    name: String(b.name || '打卡点').trim() || '打卡点',
    lat,
    lng,
    radius: Math.max(20, Math.min(5000, Number(b.radius) || 300)),
  };
  const idx = cfg.fences.findIndex((f) => f.id === item.id);
  if (idx >= 0) cfg.fences[idx] = item;
  else cfg.fences.push(item);
  saveConfig();
  res.json({ ok: true, fences: cfg.fences });
});

app.delete('/api/admin/fences/:id', requireAdmin, (req, res) => {
  cfg.fences = cfg.fences.filter((f) => f.id !== req.params.id);
  saveConfig();
  res.json({ ok: true, fences: cfg.fences });
});

/* ------------------------------------------------------------- 系统设置 */

app.get('/api/admin/config', requireAdmin, (req, res) => {
  const { adminToken, ...rest } = cfg;
  res.json(rest);
});

app.post('/api/admin/config', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.company != null) cfg.company = String(b.company);
  if (b.siteName != null) cfg.siteName = String(b.siteName);
  if (b.requireGeo != null) cfg.requireGeo = !!b.requireGeo;
  if (b.maxAccuracy != null) cfg.maxAccuracy = Number(b.maxAccuracy);
  if (b.enforceWorkDays != null) cfg.enforceWorkDays = !!b.enforceWorkDays;
  if (b.warnThreshold != null) cfg.warnThreshold = Math.max(1, Number(b.warnThreshold) || 3);
  if (Array.isArray(b.workDays)) {
    const days = [...new Set(b.workDays.map(Number).filter((d) => d >= 0 && d <= 6))].sort();
    cfg.workDays = days.length ? days : [1, 2, 3, 4];
  }
  if (b.thresholds) cfg.thresholds = { ...cfg.thresholds, ...b.thresholds };
  saveConfig();
  const { adminToken, ...rest } = cfg;
  res.json({ ok: true, config: rest });
});

/* ------------------------------------------------------------- 请假 */

function getLeaves() {
  return store.read('leaves.json', []);
}

function saveLeaves(list) {
  store.write('leaves.json', list);
}

/** 请假区间展开成「上班日」列表，非上班日不计入请假天数 */
function leaveWorkDates(startDate, endDate) {
  const out = [];
  let cur = startDate;
  let guard = 0;
  while (cur && cur <= endDate && guard++ < 200) {
    if (isWorkDay(cur)) out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

/** 员工提交请假（公开接口，用工号+姓名做轻校验） */
app.post('/api/leaves', (req, res) => {
  const b = req.body || {};
  const empNo = String(b.empNo || '').trim();
  const name = String(b.name || '').trim();
  const startDate = String(b.startDate || '').trim();
  const endDate = String(b.endDate || startDate).trim();
  const type = String(b.type || '事假').trim();
  const reason = String(b.reason || '').trim().slice(0, 200);

  if (!empNo || !name) return res.status(400).json({ ok: false, error: '请填写工号和姓名' });
  if (!parseDate(startDate) || !parseDate(endDate)) {
    return res.status(400).json({ ok: false, error: '请选择有效的请假日期' });
  }
  if (endDate < startDate) return res.status(400).json({ ok: false, error: '结束日期不能早于开始日期' });

  const employee = getEmployees().find((e) => e.empNo === empNo);
  if (!employee) return res.status(404).json({ ok: false, error: '工号不存在，请核对后重试' });
  if (employee.name !== name) return res.status(400).json({ ok: false, error: '姓名与工号不匹配' });

  const dates = leaveWorkDates(startDate, endDate);
  if (!dates.length) return res.status(400).json({ ok: false, error: '所选日期内没有上班日，无需请假' });

  const list = getLeaves();
  const conflict = list.find(
    (l) => l.empNo === empNo && l.status !== 'rejected' && (l.dates || []).some((d) => dates.includes(d))
  );
  if (conflict) {
    return res.status(400).json({
      ok: false,
      error: `所选日期与已提交的申请重叠（${conflict.startDate} ~ ${conflict.endDate}）`,
    });
  }

  const item = {
    id: 'L' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
    empNo,
    name: employee.name,
    dept: employee.dept || '',
    startDate,
    endDate,
    dates,
    days: dates.length,
    type,
    reason,
    status: 'pending',
    createdAt: new Date().toISOString(),
    reviewedAt: null,
    reviewNote: '',
  };
  list.push(item);
  saveLeaves(list);
  res.json({ ok: true, leave: item });
});

app.get('/api/leaves', requireAdmin, (req, res) => {
  let list = getLeaves();
  if (req.query.status) list = list.filter((l) => l.status === req.query.status);
  if (req.query.start) list = list.filter((l) => l.endDate >= req.query.start);
  if (req.query.end) list = list.filter((l) => l.startDate <= req.query.end);
  res.json(list.slice().reverse());
});

app.post('/api/leaves/:id/review', requireAdmin, (req, res) => {
  const { status, note } = req.body || {};
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: '状态不合法' });
  const list = getLeaves();
  const item = list.find((l) => l.id === req.params.id);
  if (!item) return res.status(404).json({ error: '申请不存在' });
  item.status = status;
  item.reviewedAt = new Date().toISOString();
  item.reviewNote = String(note || '').slice(0, 200);
  saveLeaves(list);
  res.json({ ok: true, leave: item });
});

app.delete('/api/leaves/:id', requireAdmin, (req, res) => {
  saveLeaves(getLeaves().filter((l) => l.id !== req.params.id));
  res.json({ ok: true });
});

/* ------------------------------------------- 异常提醒（请假 + 缺勤次数） */

/** 统计某月每人的请假天数与缺勤天数，合计达到阈值即提示 */
function computeAlerts(monthStr) {
  const base = parseDate(monthStr || '') ? monthStr : todayStr();
  const { start, end } = periodRange('month', base);
  const today = todayStr();
  // 只统计已经过去的日子，今天还没打卡不算缺勤
  const pastWorkDates = workDatesBetween(start, end).filter((d) => d < today);
  const threshold = Number(cfg.warnThreshold) || 3;

  const okRecords = store.read('records.json', []).filter((r) => r.status === 'ok');
  const punched = new Set(okRecords.map((r) => `${r.empNo}|${r.date}`));

  const leaveSet = new Set();
  getLeaves()
    .filter((l) => l.status === 'approved')
    .forEach((l) => (l.dates || []).forEach((d) => leaveSet.add(`${l.empNo}|${d}`)));

  const rows = [];
  for (const e of getEmployees()) {
    const since = String(e.enrolledAt || '').slice(0, 10);
    let leaveDays = 0;
    let absentDays = 0;
    const absentDates = [];
    for (const d of pastWorkDates) {
      // 建档当天及之前不算缺勤：人员多为当天中午才录入，上午无法打卡
      if (since && d <= since) continue;
      const k = `${e.empNo}|${d}`;
      if (leaveSet.has(k)) leaveDays++;
      else if (!punched.has(k)) {
        absentDays++;
        absentDates.push(d);
      }
    }
    const total = leaveDays + absentDays;
    if (total >= threshold) {
      rows.push({
        empNo: e.empNo,
        name: e.name,
        dept: e.dept || '',
        leaveDays,
        absentDays,
        total,
        absentDates: absentDates.slice(-10),
      });
    }
  }
  rows.sort((a, b) => b.total - a.total);
  // 拆分请假/缺勤触发：让文案说清楚到底是谁请假、谁缺勤
  const leaveCount = rows.filter((r) => r.leaveDays > 0).length;
  const absentCount = rows.filter((r) => r.absentDays > 0).length;
  const month = start.slice(0, 7);
  // 签名：名单或次数一变就自动重新提示（忽略只对当前这一批数据有效）
  const sig = rows.map((r) => `${r.empNo}:${r.leaveDays}:${r.absentDays}`).join('|');
  const dismissed = (cfg.alertsDismissed || {})[month] === sig;
  return { month, threshold, count: rows.length, leaveCount, absentCount, sig, dismissed, rows };
}

app.get('/api/admin/alerts', requireAdmin, (req, res) => {
  res.json(computeAlerts(req.query.month));
});

/** 忽略当前提醒（记住签名，数据变化后自动重现） */
app.post('/api/admin/alerts/dismiss', requireAdmin, (req, res) => {
  const month = String((req.body || {}).month || '').slice(0, 7);
  const sig = String((req.body || {}).sig || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ ok: false, error: '月份无效' });
  if (!cfg.alertsDismissed || typeof cfg.alertsDismissed !== 'object') cfg.alertsDismissed = {};
  cfg.alertsDismissed[month] = sig;
  saveConfig();
  res.json({ ok: true });
});

/* ------------------------------------------------------------- 导出 */

const PERIOD_CN = { day: '日报', week: '周报', month: '月报' };

function csvOf(rows) {
  const esc = (c) => `"${String(c == null ? '' : c).replace(/"/g, '""')}"`;
  return '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
}

/** 考勤汇总：人员为行、上班日为列，格子里是打卡时间 / 请假 / 缺勤 */
app.get('/api/export/attendance', requireAdmin, (req, res) => {
  const period = ['day', 'week', 'month'].includes(req.query.period) ? req.query.period : 'day';
  const { start, end } = periodRange(period, req.query.date);
  const workDates = workDatesBetween(start, end);
  const today = todayStr();

  const records = store
    .read('records.json', [])
    .filter((r) => r.status === 'ok' && r.date >= start && r.date <= end);

  const idx = new Map();
  for (const r of records) {
    const k = `${r.empNo}|${r.date}`;
    const cur = idx.get(k) || { in: '', out: '' };
    if (r.type === 'in') {
      if (!cur.in || r.time < cur.in) cur.in = r.time;
    } else if (!cur.out || r.time > cur.out) {
      cur.out = r.time;
    }
    idx.set(k, cur);
  }

  const leaveSet = new Set();
  getLeaves()
    .filter((l) => l.status === 'approved')
    .forEach((l) => (l.dates || []).forEach((d) => leaveSet.add(`${l.empNo}|${d}`)));

  const head = [
    '工号',
    '姓名',
    '部门',
    ...workDates.map((d) => `${d.slice(5)} ${WEEKDAY_CN[weekdayOf(d)]}`),
    '出勤(天)',
    '请假(天)',
    '缺勤(天)',
  ];
  const rows = [head];

  for (const e of getEmployees()) {
    const since = String(e.enrolledAt || '').slice(0, 10);
    const cells = [];
    let present = 0;
    let leave = 0;
    let absent = 0;
    for (const d of workDates) {
      const k = `${e.empNo}|${d}`;
      if (since && d < since) {
        cells.push('');
        continue;
      }
      const rec = idx.get(k);
      if (rec) {
        present++;
        cells.push(rec.in + (rec.out ? '-' + rec.out : ''));
      } else if (leaveSet.has(k)) {
        leave++;
        cells.push('请假');
      } else if (d < today) {
        absent++;
        cells.push('缺勤');
      } else {
        cells.push('');
      }
    }
    rows.push([e.empNo, e.name, e.dept || '', ...cells, present, leave, absent]);
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="attendance-${period}-${start}${period === 'day' ? '' : '_' + end}.csv"`
  );
  res.send(csvOf(rows));
});

/** 请假名单导出 */
app.get('/api/export/leaves', requireAdmin, (req, res) => {
  const period = ['day', 'week', 'month', 'all'].includes(req.query.period) ? req.query.period : 'month';
  const range = period === 'all' ? { start: '1970-01-01', end: '2999-12-31' } : periodRange(period, req.query.date);

  const list = getLeaves()
    .filter((l) => l.startDate <= range.end && l.endDate >= range.start)
    .sort((a, b) => (a.startDate < b.startDate ? -1 : 1));

  const statusCn = { pending: '待审批', approved: '已通过', rejected: '已驳回' };
  const typeCn = { 事假: '事假', 病假: '病假', 年假: '年假', 调休: '调休', 其他: '其他' };

  const head = [
    '工号',
    '姓名',
    '部门',
    '类型',
    '开始日期',
    '结束日期',
    '请假天数',
    '事由',
    '状态',
    '提交时间',
    '审批时间',
    '审批备注',
  ];
  const rows = [head];
  for (const l of list) {
    rows.push([
      l.empNo,
      l.name,
      l.dept || '',
      typeCn[l.type] || l.type,
      l.startDate,
      l.endDate,
      l.days,
      l.reason || '',
      statusCn[l.status] || l.status,
      fmtLocal(l.createdAt),
      fmtLocal(l.reviewedAt),
      l.reviewNote || '',
    ]);
  }

  const tag = period === 'all' ? 'all' : `${period}-${range.start}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leaves-${tag}.csv"`);
  res.send(csvOf(rows));
});

/* ------------------------------------------------------------- 记录 */

app.get('/api/records', requireAdmin, (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 300, 3000);
  let list = store.read('records.json', []);
  // 打卡失败的记录默认不展示（数据仍保留），加 ?all=1 可查看全部
  if (req.query.all !== '1') list = list.filter((r) => r.status === 'ok');
  if (req.query.date) list = list.filter((r) => r.date === req.query.date);
  if (req.query.start) list = list.filter((r) => r.date >= req.query.start);
  if (req.query.end) list = list.filter((r) => r.date <= req.query.end);
  res.json(list.slice(-limit).reverse());
});

app.delete('/api/records', requireAdmin, (req, res) => {
  store.write('records.json', []);
  res.json({ ok: true });
});

app.get('/api/records.csv', requireAdmin, (req, res) => {
  // 只导出成功记录，失败记录不进入报表
  const list = store.read('records.json', []).filter((r) => r.status === 'ok');
  const head = ['日期', '时间', '工号', '姓名', '部门', '类型', '状态', '打卡点', '纬度', '经度', '精度(米)', '距打卡点(米)', 'IP'];
  const rows = list.map((r) => [
    r.date,
    r.time,
    r.empNo,
    r.name,
    r.dept || '',
    r.type === 'in' ? '上班' : '下班',
    r.status === 'ok' ? '成功' : '拒绝',
    r.fence || '',
    r.geo ? r.geo.lat : '',
    r.geo ? r.geo.lng : '',
    r.geo && r.geo.accuracy != null ? Math.round(r.geo.accuracy) : '',
    r.distance == null ? '' : r.distance,
    r.ip || '',
  ]);
  const csv = [head, ...rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="attendance-${todayStr()}.csv"`);
  res.send('\uFEFF' + csv);
});

/* ------------------------------------------------------------- 媒体文件 */

function mediaGuard(req, res) {
  const r = resolveAdmin(req);
  if (!r.via) {
    res.status(401).send('unauthorized');
    return false;
  }
  return true;
}

app.get('/shots/:file', (req, res) => {
  if (!mediaGuard(req, res)) return;
  const p = path.join(store.SHOTS, path.basename(req.params.file));
  if (!fs.existsSync(p)) return res.status(404).send('not found');
  res.sendFile(p);
});

app.get('/photos/:file', (req, res) => {
  if (!mediaGuard(req, res)) return;
  const p = path.join(store.PHOTOS, path.basename(req.params.file));
  if (!fs.existsSync(p)) return res.status(404).send('not found');
  res.sendFile(p);
});

/* ------------------------------------------------------------------ 启动 */

function start() {
  const keyPath = path.join(CERTS, 'key.pem');
  const crtPath = path.join(CERTS, 'cert.pem');
  const host = cfg.host || '0.0.0.0';
  const servers = [];
  const hasCert = fs.existsSync(keyPath) && fs.existsSync(crtPath);
  const showHost = host === '0.0.0.0' ? 'localhost' : host;

  // HTTP 始终监听（内网自测、健康检查用）
  servers.push(
    http.createServer(app).listen(cfg.port, host, () => {
      if (!hasCert) {
        console.log(`\n  实人打卡已启动（HTTP）: http://${showHost}:${cfg.port}`);
        console.log(`    ⚠ 没有证书，浏览器会拒绝摄像头与定位`);
        console.log(`    放置 certs/key.pem 与 certs/cert.pem 后重启即可启用 HTTPS\n`);
      }
    })
  );

  // 有证书时额外开 HTTPS，手机端必须走这个
  if (hasCert) {
    const httpsPort = Number(cfg.httpsPort) || 8443;
    servers.push(
      https
        .createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(crtPath) }, app)
        .listen(httpsPort, host, () => {
          console.log(`\n  实人打卡已启动`);
          console.log(`    HTTPS : https://${showHost}:${httpsPort}   ← 手机请用这个`);
          console.log(`    HTTP  : http://${showHost}:${cfg.port}\n`);
        })
    );
  }

  const shutdown = (sig) => {
    console.log(`收到 ${sig}，正在关闭…`);
    let n = servers.length;
    servers.forEach((s) => s.close(() => --n === 0 && process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start();
