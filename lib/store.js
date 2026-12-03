'use strict';
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const SHOTS = path.join(DATA, 'shots');
const PHOTOS = path.join(DATA, 'photos');

function ensure() {
  for (const d of [DATA, SHOTS, PHOTOS]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

function read(name, fallback) {
  ensure();
  const p = path.join(DATA, name);
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

// 原子写：先写临时文件再 rename，避免进程中断导致 JSON 损坏
function write(name, data) {
  ensure();
  const p = path.join(DATA, name);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function appendRecord(record) {
  const list = read('records.json', []);
  list.push(record);
  write('records.json', list);
  return record;
}

module.exports = { read, write, appendRecord, DATA, SHOTS, PHOTOS };
