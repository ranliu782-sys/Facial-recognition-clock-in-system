/* 新增功能自测：请假、导出、提醒、失败记录隐藏、工作日判断 */
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const BASE = `http://127.0.0.1:${cfg.port || 8099}`;

const J = (o, t) => ({
  method: 'POST',
  headers: Object.assign({ 'Content-Type': 'application/json' }, t ? { Authorization: 'Bearer ' + t } : {}),
  body: JSON.stringify(o || {}),
});
const G = (t) => ({ headers: { Authorization: 'Bearer ' + t } });

const FRAME = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
const evid = (seq) => ({
  seq,
  steps: seq.map((t) => ({ type: t, passed: true, ms: 1600, peak: 0.6 })),
  durationMs: 8000,
  frames: [FRAME, FRAME],
  metrics: { motionEnergy: 0.02, sharpness: 70, screenRisk: 0.2, depthScore: 0.8, faceRatioMin: 0.2, faceRatioMax: 0.33 },
});

const ok = (c, m) => console.log((c ? '  ✓ ' : '  ✗ ') + m + (c ? '' : '   <<< 失败'));
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

(async () => {
  const login = await (await fetch(BASE + '/api/login', J({ username: 'admin', password: 'admin123' }))).json();
  if (!login.token) {
    console.log('登录失败，请确认本地管理员密码为 admin123');
    process.exit(1);
  }
  const T = login.token;

  /* 准备：打卡点 + 人员 */
  const oldFences = await (await fetch(BASE + '/api/admin/fences', G(T))).json();
  for (const f of oldFences) await fetch(BASE + '/api/admin/fences/' + f.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + T } });
  await fetch(BASE + '/api/admin/fences', J({ name: '测试点', lat: 31.2304, lng: 121.4737, radius: 300 }, T));

  // 清掉上次跑测试留下的请假记录，保证可重复执行
  const oldLeaves = await (await fetch(BASE + '/api/leaves', G(T))).json();
  for (const l of oldLeaves) {
    if (l.empNo === 'B001') {
      await fetch(BASE + '/api/leaves/' + encodeURIComponent(l.id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + T } });
    }
  }

  const desc = Array.from({ length: 128 }, (_, i) => Math.cos(i) * 0.25);
  let ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  await fetch(BASE + '/api/enroll', J({
    empNo: 'B001', name: '李测试', dept: '研发部',
    faceDescriptor: desc, method: 'camera', evidence: evid(ch.seq), sessionId: ch.sessionId, photo: FRAME,
  }, T));

  console.log('\n【1】工作日配置');
  const c0 = await (await fetch(BASE + '/api/admin/config', G(T))).json();
  ok(Array.isArray(c0.workDays) && c0.workDays.join(',') === '1,2,3,4', `默认上班日 周一~周四（实际 ${c0.workDays}）`);
  ok(c0.enforceWorkDays === true, '默认禁止非上班日打卡');

  console.log('\n【2】请假申请');
  const today = new Date();
  const tomorrow = new Date(Date.now() + 86400000);
  const bad = await fetch(BASE + '/api/leaves', J({ empNo: 'B001', name: '王五', startDate: iso(today), endDate: iso(today) }));
  ok(bad.status === 400, '姓名与工号不符被拒绝');

  const noEmp = await fetch(BASE + '/api/leaves', J({ empNo: 'ZZZ', name: '谁', startDate: iso(today) }));
  ok(noEmp.status === 404, '工号不存在被拒绝');

  let r = await (await fetch(BASE + '/api/leaves', J({
    empNo: 'B001', name: '李测试', startDate: iso(today), endDate: iso(tomorrow), type: '事假', reason: '家里有事',
  }))).json();
  ok(r.ok && r.leave.status === 'pending', `提交成功（${r.leave.startDate} ~ ${r.leave.endDate}，${r.leave.days} 天）`);
  const leaveId = r.leave.id;

  const dup = await fetch(BASE + '/api/leaves', J({
    empNo: 'B001', name: '李测试', startDate: iso(today), endDate: iso(today), type: '病假',
  }));
  ok(dup.status === 400, '同日期重复申请被拒绝');

  const pend = await (await fetch(BASE + '/api/leaves?status=pending', G(T))).json();
  ok(pend.length >= 1, `待审批列表有 ${pend.length} 条`);

  console.log('\n【3】审批');
  r = await (await fetch(BASE + `/api/leaves/${leaveId}/review`, J({ status: 'approved' }, T))).json();
  ok(r.ok && r.leave.status === 'approved', '审批通过');

  console.log('\n【4】考勤导出');
  for (const p of ['day', 'week', 'month']) {
    const res = await fetch(BASE + `/api/export/attendance?period=${p}&date=${iso(today)}&token=${T}`);
    const csv = await res.text();
    const hit = csv.includes('李测试') && (csv.includes('请假') || csv.includes('出勤'));
    ok(res.ok && hit, `${p} 导出成功（${csv.split('\n').length - 1} 行 / ${csv.length} 字节）`);
  }

  console.log('\n【5】请假名单导出');
  const lv = await (await fetch(BASE + `/api/export/leaves?period=month&date=${iso(today)}&token=${T}`)).text();
  ok(lv.includes('李测试') && lv.includes('事假') && lv.includes('已通过'), '请假名单含姓名/类型/状态');
  const all = await (await fetch(BASE + `/api/export/leaves?period=all&token=${T}`)).text();
  ok(all.includes('李测试'), '全部请假导出正常');

  console.log('\n【6】管理员提醒');
  const al = await (await fetch(BASE + '/api/admin/alerts', G(T))).json();
  ok(typeof al.count === 'number' && al.threshold >= 1, `阈值 ${al.threshold}，当前 ${al.count} 人触发`);
  if (al.count) console.log('    ', al.rows.map((x) => `${x.name}(请假${x.leaveDays}/缺勤${x.absentDays})`).join('，'));

  console.log('\n【7】失败记录默认隐藏');
  // 造一条失败记录：超出围栏
  ch = await (await fetch(BASE + '/api/challenge', J({}))).json();
  await fetch(BASE + '/api/punch', J({
    empNo: 'B001', sessionId: ch.sessionId, faceDescriptor: desc, evidence: evid(ch.seq),
    geo: { lat: 40.0, lng: 116.0, accuracy: 10, timestamp: Date.now(), samples: 4 },
  }));
  const onlyOk = await (await fetch(BASE + '/api/records', G(T))).json();
  const withAll = await (await fetch(BASE + '/api/records?all=1', G(T))).json();
  ok(onlyOk.every((x) => x.status === 'ok'), `默认只返回成功记录（${onlyOk.length} 条）`);
  ok(withAll.length > onlyOk.length, `?all=1 可看到失败记录（共 ${withAll.length} 条）`);

  console.log('');
})();
