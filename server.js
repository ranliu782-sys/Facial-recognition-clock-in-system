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
  return {
    siteName: cfg.siteName,
    company: cfg.company,
    requireGeo: cfg.requireGeo,
    maxAccuracy: cfg.maxAccuracy,
    fences: publicFences(),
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
  if (b.thresholds) cfg.thresholds = { ...cfg.thresholds, ...b.thresholds };
  saveConfig();
  const { adminToken, ...rest } = cfg;
  res.json({ ok: true, config: rest });
});

/* ------------------------------------------------------------- 记录 */

app.get('/api/records', requireAdmin, (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 200, 2000);
  const date = req.query.date;
  let list = store.read('records.json', []);
  if (date) list = list.filter((r) => r.date === date);
  res.json(list.slice(-limit).reverse());
});

app.delete('/api/records', requireAdmin, (req, res) => {
  store.write('records.json', []);
  res.json({ ok: true });
});

app.get('/api/records.csv', requireAdmin, (req, res) => {
  const list = store.read('records.json', []);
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
