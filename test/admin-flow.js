/* 管理端流程自测：登录 → 改密 → 打卡地址 → 人员录入 → 打卡 */
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const BASE = `http://127.0.0.1:${cfg.port || 8099}`;

const J = (o, token) => ({
  method: 'POST',
  headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
  body: JSON.stringify(o || {}),
});
const G = (token) => ({ headers: token ? { Authorization: 'Bearer ' + token } : {} });

const FRAME = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
const evidenceOf = (seq) => ({
  seq,
  steps: seq.map((t) => ({ type: t, passed: true, ms: 1600, peak: 0.6 })),
  durationMs: 8000,
  frames: [FRAME, FRAME],
  metrics: { motionEnergy: 0.02, sharpness: 70, screenRisk: 0.2, depthScore: 0.8, faceRatioMin: 0.2, faceRatioMax: 0.33 },
});

const ok = (c, m) => console.log((c ? '  ✓ ' : '  ✗ ') + m + (c ? '' : '  <<< 失败'));

(async () => {
  console.log('\n【1】登录与权限');
  const bad = await fetch(BASE + '/api/login', J({ username: 'admin', password: 'wrong' }));
  ok(bad.status === 401, '错误密码被拒绝 (401)');

  const noauth = await fetch(BASE + '/api/employees');
  ok(noauth.status === 401, '未登录访问管理接口被拒绝 (401)');

  let r = await (await fetch(BASE + '/api/login', J({ username: 'admin', password: 'admin123' }))).json();
  ok(!!r.token, '默认账号 admin/admin123 登录成功');
  ok(r.admin.mustChangePassword === true, '提示必须修改初始密码');
  let token = r.token;

  console.log('\n【2】修改密码');
  let cp = await fetch(BASE + '/api/admin/password', J({ oldPassword: 'admin123', newPassword: 'Clock@2026' }, token));
  ok(cp.ok, '修改密码成功');

  const oldLogin = await fetch(BASE + '/api/login', J({ username: 'admin', password: 'admin123' }));
  ok(oldLogin.status === 401, '旧密码已失效');

  r = await (await fetch(BASE + '/api/login', J({ username: 'admin', password: 'Clock@2026' }))).json();
  ok(!!r.token && r.admin.mustChangePassword === false, '新密码登录成功且不再强制改密');
  token = r.token;

  console.log('\n【3】打卡地址');
  const f1 = await (await fetch(BASE + '/api/admin/fences', J({ name: '总部', lat: 31.2304, lng: 121.4737, radius: 300 }, token))).json();
  const f2 = await (await fetch(BASE + '/api/admin/fences', J({ name: '分部', lat: 31.3, lng: 121.55, radius: 200 }, token))).json();
  ok(f2.fences.length === 2, `已添加两个打卡地址（${f2.fences.map((x) => x.name).join('、')}）`);

  const badFence = await fetch(BASE + '/api/admin/fences', J({ name: 'x', lat: 999, lng: 0, radius: 100 }, token));
  ok(badFence.status === 400, '非法经纬度被拒绝');

  console.log('\n【4】添加人员与人脸');
  const descriptor = Array.from({ length: 128 }, (_, i) => Math.cos(i) * 0.25);
  let ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  let en = await (await fetch(BASE + '/api/enroll', J({
    empNo: 'A001', name: '张三', dept: '运营部', phone: '13800000000',
    faceDescriptor: descriptor, method: 'camera',
    evidence: evidenceOf(ch.seq), sessionId: ch.sessionId, photo: FRAME,
  }, token))).json();
  ok(en.ok, '摄像头活体录入成功');

  const staff = await (await fetch(BASE + '/api/employees', G(token))).json();
  ok(staff.length === 1 && staff[0].dept === '运营部' && !!staff[0].photo, `人员列表正确（${staff[0].name} / ${staff[0].dept} / 有头像）`);

  // 照片建档必须确认风险
  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  const noRisk = await fetch(BASE + '/api/enroll', J({
    empNo: 'A002', name: '李四', faceDescriptor: descriptor, method: 'photo', photo: FRAME,
  }, token));
  ok(noRisk.status === 400, '照片建档未确认风险被拒绝');

  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  const withRisk = await (await fetch(BASE + '/api/enroll', J({
    empNo: 'A002', name: '李四', faceDescriptor: descriptor, method: 'photo', photo: FRAME, confirmRisk: true,
  }, token))).json();
  ok(withRisk.ok, '确认风险后照片建档成功（标记为风险录入）');

  const list2 = await (await fetch(BASE + '/api/employees', G(token))).json();
  ok(list2.length === 2, '人员总数为 2');

  console.log('\n【5】打卡与围栏');
  const geoIn = { lat: 31.23055, lng: 121.4738, accuracy: 15, timestamp: Date.now(), samples: 5 };
  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  const p1 = await (await fetch(BASE + '/api/punch', J({
    empNo: 'A001', sessionId: ch.sessionId, faceDescriptor: descriptor, evidence: evidenceOf(ch.seq), geo: geoIn,
  }))).json();
  ok(p1.ok, '总部范围内打卡成功');
  ok(p1.record.fence === '总部', `记录打卡点：${p1.record.fence}`);

  const geoIn2 = { lat: 31.3005, lng: 121.5502, accuracy: 12, timestamp: Date.now(), samples: 4 };
  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  const p2 = await (await fetch(BASE + '/api/punch', J({
    empNo: 'A002', sessionId: ch.sessionId, faceDescriptor: descriptor, evidence: evidenceOf(ch.seq), geo: geoIn2,
  }))).json();
  ok(p2.ok && p2.record.fence === '分部', '分部范围内打卡成功（多打卡点生效）');

  const geoOut = { lat: 31.4, lng: 121.7, accuracy: 10, timestamp: Date.now(), samples: 4 };
  const recsBefore = (await (await fetch(BASE + '/api/records', G(token))).json()).length;
  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  const p3 = await (await fetch(BASE + '/api/punch', J({
    empNo: 'A001', sessionId: ch.sessionId, faceDescriptor: descriptor, evidence: evidenceOf(ch.seq), geo: geoOut,
  }))).json();
  ok(!p3.ok, '范围外打卡被拒绝');

  console.log('\n【6】管理员账号管理');
  const add = await (await fetch(BASE + '/api/admins', J({ username: 'hr01', name: '人事专员', password: 'Hr@12345' }, token))).json();
  ok(add.ok && add.admins.length === 2, '新增管理员成功');

  const self = add.admins.find((a) => a.username === 'admin');
  const delSelf = await fetch(BASE + '/api/admins/' + self.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
  ok(delSelf.status === 400, '不能删除当前登录账号');

  console.log('\n【7】记录导出');
  const csv = await (await fetch(BASE + '/api/records.csv?token=' + token)).text();
  ok(csv.includes('张三') && csv.includes('打卡点'), 'CSV 导出含姓名与打卡点列');

  const recs = await (await fetch(BASE + '/api/records', G(token))).json();
  console.log(`\n记录 ${recs.length} 条，状态：${recs.map((x) => x.status).join(', ')}`);
  console.log('');
})();
