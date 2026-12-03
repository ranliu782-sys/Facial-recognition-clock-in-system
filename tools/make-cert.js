#!/usr/bin/env node
/*
 * 生成自签名 HTTPS 证书
 * 用法:
 *   node tools/make-cert.js 203.0.113.10          # 用 IP 访问
 *   node tools/make-cert.js clock.example.com     # 用域名访问
 *
 * 说明：自签名证书浏览器会提示不安全，需在每台手机上手动信任一次。
 * 正式使用建议申请受信任的证书（腾讯云免费 SSL / Let's Encrypt）。
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const host = process.argv[2];
if (!host) {
  console.error('用法: node tools/make-cert.js <IP 或 域名>');
  process.exit(1);
}

const CERT_DIR = path.join(__dirname, '..', 'certs');
if (!fs.existsSync(CERT_DIR)) fs.mkdirSync(CERT_DIR, { recursive: true });

const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
const san = isIp ? `IP:${host}` : `DNS:${host}`;

const keyPath = path.join(CERT_DIR, 'key.pem');
const crtPath = path.join(CERT_DIR, 'cert.pem');

console.log(`正在为 ${host} 生成证书…`);
try {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath,
    '-out', crtPath,
    '-days', '825',
    '-subj', `/C=CN/O=FaceClockIn/CN=${host}`,
    '-addext', `subjectAltName=${san}`,
  ], { stdio: 'inherit' });
  console.log('\n完成：');
  console.log('  ' + keyPath);
  console.log('  ' + crtPath);
  console.log('\n重启服务后即自动以 HTTPS 启动。');
} catch (e) {
  console.error('\n生成失败，请确认本机已安装 openssl。');
  console.error('Windows 可使用 Git Bash 自带的 openssl，或改用受信任证书。');
  process.exit(1);
}
