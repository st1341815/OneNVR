'use strict';

/**
 * 初始化 / 重置管理员账号。
 * 由 FPK 安装向导、设置向导调用；密码只经环境变量传入，不落盘。
 *
 * 环境变量：
 *   NVR_DATA_DIR     数据目录
 *   NVR_ADMIN_USER   用户名
 *   NVR_ADMIN_PASS   密码
 *   NVR_ADMIN_RESET  1 = 用户已存在时重置密码
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const cfg = config.build();

/**
 * 只确保数据库所在目录存在即可，绝不能调用 config.ensureDirs(cfg)。
 * 原因（2026-12-15 真机事故）：ensureDirs 会顺带 mkdir cfg.videoDir，而本脚本
 * 由安装回调以包用户身份运行、只注入了 NVR_DATA_DIR，videoDir 会回落到硬编码
 * 默认 /vol1/nvr/video；包用户对 /vol1 无权限 → EACCES → 脚本崩溃 → 管理员
 * 密码写不进库 → 服务启动生成随机密码，用户装完登不上。初始化管理员与录像
 * 目录无关，这里只建 dataDir 就够。
 */
try { fs.mkdirSync(cfg.dataDir, { recursive: true }); } catch (e) {
  console.error('无法创建数据目录：' + cfg.dataDir + '（' + e.message + '）');
  process.exit(2);
}

const db = require('../db');
const pass = require('../util/pass');
const auth = require('../api/auth');

const user = String(cfg.adminUser || 'admin').trim();
const pwd = String(cfg.adminPass || '');
const reset = String(process.env.NVR_ADMIN_RESET || '0') === '1';

if (!pwd || pwd.length < 8) {
  console.error('密码不符合要求（至少 8 位）');
  process.exit(2);
}
if (!/[A-Za-z]/.test(pwd) || !/[0-9]/.test(pwd)) {
  console.error('密码需同时包含字母和数字');
  process.exit(2);
}

db.open(cfg.dbFile);
const d = db.get();

let existing = d.get('SELECT * FROM users WHERE username=?', user);

// 重置模式下用户名对不上时，回退到库里现存的第一个管理员。
// 为什么需要：老版本的 nvr.conf 不记用户名，若安装时把 admin 改成了别的名字，
// 「应用设置 → 重置密码」会以为账号不存在，从而凭空新建一个 admin，用户原账号密码根本没变。
if (!existing && reset) {
  const fallback = d.get('SELECT * FROM users WHERE role=? ORDER BY id LIMIT 1', 'admin');
  if (fallback) {
    console.log('用户名「' + user + '」不存在，改为重置现存管理员「' + fallback.username + '」');
    existing = fallback;
  }
}

if (existing) {
  if (!reset) {
    console.log('管理员 ' + existing.username + ' 已存在，保留原密码');
  } else {
    d.run('UPDATE users SET password=?, enabled=1, role=? WHERE id=?', pass.hash(pwd), 'admin', existing.id);
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), existing.id, existing.username, 'password-reset', '', 'wizard', '');
    console.log('管理员 ' + existing.username + ' 密码已重置');
  }
} else {
  const r = d.run(
    'INSERT INTO users (username,password,role,enabled,channel_scope,created_at) VALUES (?,?,?,?,?,?)',
    user, pass.hash(pwd), 'admin', 1, '', Date.now()
  );
  console.log('管理员 ' + user + ' 已创建（id=' + r.lastId + '）');
}

// 首次初始化时顺带确保默认录像计划表结构就位
const n = d.get('SELECT COUNT(*) AS c FROM channels').c;
console.log('当前通道数：' + n);

db.get().close();
