'use strict';
/*
 * 管理员认证
 * ---------------------------------------------------------------
 * - 密码用 scrypt 加盐哈希存储，明文不落盘
 * - 登录后签发会话令牌（内存态，12 小时过期，重启即失效）
 * - 兼容旧的 adminToken（脚本/接口调用可直接用）
 */
const crypto = require('crypto');
const store = require('./store');

const SESSION_TTL = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> { adminId, username, expiresAt }

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function readAdmins() {
  return store.read('admins.json', []);
}

function writeAdmins(list) {
  store.write('admins.json', list);
}

function publicAdmin(a) {
  return {
    id: a.id,
    username: a.username,
    name: a.name,
    role: a.role || 'admin',
    mustChangePassword: !!a.mustChangePassword,
    lastLogin: a.lastLogin || null,
    createdAt: a.createdAt,
  };
}

/**
 * 首次启动创建默认管理员。
 * 默认账号 admin / admin123，并要求首次登录后立即改密。
 */
function ensureDefaultAdmin() {
  const list = readAdmins();
  if (list.length) return null;

  const salt = crypto.randomBytes(16).toString('hex');
  const admin = {
    id: crypto.randomUUID(),
    username: 'admin',
    name: '系统管理员',
    role: 'admin',
    salt,
    passHash: hashPassword('admin123', salt),
    mustChangePassword: true,
    createdAt: new Date().toISOString(),
    lastLogin: null,
  };
  writeAdmins([admin]);

  console.log('\n  ┌──────────────────────────────────────────────┐');
  console.log('  │  已创建默认管理员                            │');
  console.log('  │  账号：admin    密码：admin123               │');
  console.log('  │  首次登录后必须修改密码                      │');
  console.log('  └──────────────────────────────────────────────┘\n');
  return { username: 'admin', password: 'admin123' };
}

function login(username, password) {
  const list = readAdmins();
  const admin = list.find((a) => a.username === String(username || '').trim());
  if (!admin) return null;
  const calc = hashPassword(password, admin.salt);
  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(admin.passHash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  admin.lastLogin = new Date().toISOString();
  writeAdmins(list);

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, {
    adminId: admin.id,
    username: admin.username,
    expiresAt: Date.now() + SESSION_TTL,
  });
  return { token, admin: publicAdmin(admin), expiresIn: SESSION_TTL };
}

function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return s;
}

function logout(token) {
  sessions.delete(token);
}

function getAdminById(id) {
  return readAdmins().find((a) => a.id === id) || null;
}

function changePassword(adminId, oldPassword, newPassword) {
  const list = readAdmins();
  const admin = list.find((a) => a.id === adminId);
  if (!admin) return { ok: false, error: '管理员不存在' };
  if (String(newPassword || '').length < 6) return { ok: false, error: '新密码至少 6 位' };
  if (hashPassword(oldPassword, admin.salt) !== admin.passHash) {
    return { ok: false, error: '原密码不正确' };
  }
  admin.salt = crypto.randomBytes(16).toString('hex');
  admin.passHash = hashPassword(newPassword, admin.salt);
  admin.mustChangePassword = false;
  writeAdmins(list);
  // 其它设备的会话全部失效
  for (const [t, s] of sessions) if (s.adminId === adminId) sessions.delete(t);
  return { ok: true };
}

/** 新增/修改管理员账号 */
function saveAdmin({ id, username, name, password }) {
  const list = readAdmins();
  if (id) {
    const admin = list.find((a) => a.id === id);
    if (!admin) return { ok: false, error: '管理员不存在' };
    if (username && username !== admin.username) {
      if (list.some((a) => a.username === username)) return { ok: false, error: '账号已存在' };
      admin.username = username;
    }
    if (name) admin.name = name;
    if (password) {
      if (String(password).length < 6) return { ok: false, error: '密码至少 6 位' };
      admin.salt = crypto.randomBytes(16).toString('hex');
      admin.passHash = hashPassword(password, admin.salt);
      admin.mustChangePassword = false;
    }
  } else {
    if (!username || !password) return { ok: false, error: '账号和密码必填' };
    if (String(password).length < 6) return { ok: false, error: '密码至少 6 位' };
    if (list.some((a) => a.username === username)) return { ok: false, error: '账号已存在' };
    const salt = crypto.randomBytes(16).toString('hex');
    list.push({
      id: crypto.randomUUID(),
      username,
      name: name || username,
      role: 'admin',
      salt,
      passHash: hashPassword(password, salt),
      mustChangePassword: false,
      createdAt: new Date().toISOString(),
      lastLogin: null,
    });
  }
  writeAdmins(list);
  return { ok: true };
}

function listAdmins() {
  return readAdmins().map(publicAdmin);
}

function removeAdmin(id, currentId) {
  if (id === currentId) return { ok: false, error: '不能删除当前登录的账号' };
  const list = readAdmins();
  if (list.length <= 1) return { ok: false, error: '至少保留一个管理员' };
  writeAdmins(list.filter((a) => a.id !== id));
  return { ok: true };
}

module.exports = {
  ensureDefaultAdmin,
  login,
  getSession,
  logout,
  getAdminById,
  changePassword,
  saveAdmin,
  listAdmins,
  removeAdmin,
  publicAdmin,
  SESSION_TTL,
};
