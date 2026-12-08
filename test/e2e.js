/* 端到端自测：验证服务端判定链（合法通过 / 照片作弊拒绝） */
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const BASE = `http://127.0.0.1:${cfg.port || 8099}`;
const TOKEN = process.argv[2] || cfg.adminToken;

const j = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
const adm = (o) => ({ ...j(o), headers: { 'Content-Type': 'application/json', 'x-admin-token': TOKEN } });

const FRAME = 'data:image/jpeg;base64,' + 'A'.repeat(2000);

function goodEvidence(seq) {
  return {
    seq,
    steps: seq.map((t) => ({ type: t, passed: true, ms: 1800, peak: 0.5 })),
    durationMs: 9000,
    frames: [FRAME, FRAME],
    metrics: {
      motionEnergy: 0.021,
      sharpness: 68,
      screenRisk: 0.2,
      depthScore: 0.8,
      faceRatioMin: 0.2,
      faceRatioMax: 0.34,
    },
  };
}

(async () => {
  // 1) 设置打卡点（先清掉旧点，保证每次测试环境干净）
  const old = await fetch(BASE + '/api/admin/fences', { headers: { 'x-admin-token': TOKEN } }).then((r) => r.json());
  for (const f of old || []) {
    await fetch(BASE + '/api/admin/fences/' + f.id, { method: 'DELETE', headers: { 'x-admin-token': TOKEN } });
  }
  await fetch(BASE + '/api/admin/fences', adm({ name: '测试点', lat: 31.2304, lng: 121.4737, radius: 300 }));
  console.log('✓ 打卡点已设置');

  const clear = () => fetch(BASE + '/api/records', { method: 'DELETE', headers: { 'x-admin-token': TOKEN } });
  await clear();

  const descriptor = Array.from({ length: 128 }, (_, i) => Math.sin(i) * 0.3);

  // 2) 录入
  let ch = await (await fetch(BASE + '/api/challenge', j({}))).json();
  const enr = await fetch(BASE + '/api/enroll', adm({
    empNo: 'T001', name: '测试员工', faceDescriptor: descriptor,
    evidence: goodEvidence(ch.seq), sessionId: ch.sessionId,
  })).then((r) => r.json());
  console.log('✓ 录入:', enr.ok ? '成功' : enr.error);

  const geo = { lat: 31.23055, lng: 121.4738, accuracy: 18, timestamp: Date.now(), samples: 5, source: 'gps' };

  // 3) 合法打卡
  ch = await (await fetch(BASE + '/api/challenge', j({}))).json();
  const ok = await fetch(BASE + '/api/punch', j({
    empNo: 'T001', sessionId: ch.sessionId, faceDescriptor: descriptor,
    evidence: goodEvidence(ch.seq), geo,
  })).then((r) => r.json());
  console.log('\n[合法打卡]', ok.ok ? '通过 ✓' : '拒绝 ✗');
  (ok.checks || []).forEach((c) => console.log('   ', c.ok ? '✓' : '✗', c.label, '-', c.detail));

  // 4) 照片作弊：静态画面（微动能量≈0）+ 动作瞬时完成
  await clear();
  ch = await (await fetch(BASE + '/api/challenge', j({}))).json();
  const fakeEv = goodEvidence(ch.seq);
  fakeEv.metrics.motionEnergy = 0.0004;
  fakeEv.metrics.sharpness = 12;
  fakeEv.steps = ch.seq.map((t) => ({ type: t, passed: true, ms: 120, peak: 0.5 }));
  fakeEv.durationMs = 900;
  const bad = await fetch(BASE + '/api/punch', j({
    empNo: 'T001', sessionId: ch.sessionId, faceDescriptor: descriptor, evidence: fakeEv, geo,
  })).then((r) => r.json());
  console.log('\n[照片作弊]', bad.ok ? '通过 ✗（有问题）' : '拒绝 ✓');
  (bad.checks || []).filter((c) => !c.ok).forEach((c) => console.log('   ✗', c.label, '-', c.detail));

  // 5) 不在围栏内
  await clear();
  ch = await (await fetch(BASE + '/api/challenge', j({}))).json();
  const far = await fetch(BASE + '/api/punch', j({
    empNo: 'T001', sessionId: ch.sessionId, faceDescriptor: descriptor,
    evidence: goodEvidence(ch.seq), geo: { ...geo, lat: 31.3, lng: 121.55 },
  })).then((r) => r.json());
  console.log('\n[异地打卡]', far.ok ? '通过 ✗（有问题）' : '拒绝 ✓');
  (far.checks || []).filter((c) => !c.ok).forEach((c) => console.log('   ✗', c.label, '-', c.detail));

  // 6) 别人冒充（换一张脸特征）
  await clear();
  ch = await (await fetch(BASE + '/api/challenge', j({}))).json();
  const other = descriptor.map((v, i) => v + (i % 2 ? 0.9 : -0.9));
  const imp = await fetch(BASE + '/api/punch', j({
    empNo: 'T001', sessionId: ch.sessionId, faceDescriptor: other,
    evidence: goodEvidence(ch.seq), geo,
  })).then((r) => r.json());
  console.log('\n[他人冒充]', imp.ok ? '通过 ✗（有问题）' : '拒绝 ✓');
  (imp.checks || []).filter((c) => !c.ok).forEach((c) => console.log('   ✗', c.label, '-', c.detail));

  // 默认接口只返回成功记录，这里用 all=1 确认被拒绝的记录也确实落库了
  const recs = await fetch(BASE + '/api/records?limit=10&all=1&token=' + TOKEN).then((r) => r.json());
  console.log('\n记录条数:', recs.length, '| 状态:', recs.map((r) => r.status).join(','));
})();
