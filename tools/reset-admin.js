#!/usr/bin/env node
/*
 * 重置管理员密码（在服务器上执行）
 * 用法：
 *   node tools/reset-admin.js <账号> <新密码>
 *   node tools/reset-admin.js                 # 只看现有账号列表
 */
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const DATA = path.join(__dirname, '..', 'data', 'admins.json');
const [, , username, password] = process.argv;

function hash(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 64).toString('hex');
}

if (!fs.existsSync(DATA)) {
  console.error('找不到 ' + DATA + '，请先启动一次服务以初始化管理员');
  process.exit(1);
}

const list = JSON.parse(fs.readFileSync(DATA, 'utf8'));

if (!username) {
  console.log('现有管理员：');
  list.forEach((a) => console.log(`  ${a.username}  (${a.name || '-'})  创建于 ${a.createdAt || '-'}`));
  console.log('\n重置密码：node tools/reset-admin.js <账号> <新密码>');
  process.exit(0);
}

const admin = list.find((a) => a.username === username);
if (!admin) {
  console.error(`账号 ${username} 不存在。现有账号：${list.map((a) => a.username).join(', ')}`);
  process.exit(1);
}
if (!password || String(password).length < 6) {
  console.error('新密码至少 6 位');
  process.exit(1);
}

admin.salt = crypto.randomBytes(16).toString('hex');
admin.passHash = hash(password, admin.salt);
admin.mustChangePassword = false;

const tmp = DATA + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
fs.renameSync(tmp, DATA);

console.log(`已重置「${admin.username}」的密码。`);
console.log('如果服务正在运行，需要重启才会清除旧会话：systemctl restart face-clockin');
