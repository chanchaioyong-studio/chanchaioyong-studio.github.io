#!/usr/bin/env node
// เปิด JamParty พร้อมลิงก์ออนไลน์ (Cloudflare Tunnel) ให้เพื่อนที่อยู่ที่อื่นเข้าได้
// ใช้:  node online.js   (หรือดับเบิลคลิก start-online.bat)
'use strict';

const { spawn, exec } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const path = require('path');

// หา cloudflared: ใน PATH หรือที่ติดตั้งไว้แต่หน้าต่างยังไม่รู้จัก (เพิ่งติดตั้งด้วย winget)
function findCloudflared() {
  if (process.platform !== 'win32') return 'cloudflared';
  const dirs = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')]
    .filter(Boolean);
  for (const d of dirs) {
    const f = d.endsWith('Links') ? path.join(d, 'cloudflared.exe') : path.join(d, 'cloudflared', 'cloudflared.exe');
    if (fs.existsSync(f)) return f;
  }
  return 'cloudflared';
}

const PORT = process.env.PORT || '3000';

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => { rl.close(); r(a.trim()); }));
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

(async () => {
  if (!process.env.HOST_PIN) {
    let pin = '';
    while (!/^\w{4,}$/.test(pin)) {
      pin = await ask('ตั้ง PIN สำหรับหน้าควบคุม (อย่างน้อย 4 ตัว เช่น 1234): ');
    }
    process.env.HOST_PIN = pin;
  }
  process.env.PORT = PORT;
  const port = await require('./server.js').ready; // เปิดเซิร์ฟเวอร์ (ได้พอร์ตจริงกลับมา)

  console.log('⏳ กำลังสร้างลิงก์ออนไลน์… (ประมาณ 5-15 วินาที)');
  const cf = spawn(findCloudflared(), ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`]);
  let found = false;
  const onData = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !found) {
      found = true;
      const url = m[0];
      console.log('\n==============================================');
      console.log('✅ ออนไลน์แล้ว!');
      console.log(`   ส่งลิงก์นี้ให้เพื่อน:   ${url}/`);
      console.log(`   หน้าควบคุม (เปิดให้แล้ว): ${url}/host`);
      console.log(`   PIN: ${process.env.HOST_PIN}`);
      console.log('   ปิดหน้าต่างนี้ = เลิกเล่น (ลิงก์จะใช้ไม่ได้ทันที)');
      console.log('==============================================\n');
      setTimeout(() => openBrowser(url + '/host'), 2500); // รอ DNS ของลิงก์ใหม่พร้อม
    }
  };
  cf.stdout.on('data', onData);
  cf.stderr.on('data', onData);
  cf.on('error', () => {
    console.error('\n❌ ไม่พบโปรแกรม cloudflared');
    console.error('   Windows: เปิด PowerShell แล้วรัน  winget install --id Cloudflare.cloudflared');
    console.error('   Mac:     brew install cloudflared');
    console.error('   ติดตั้งเสร็จแล้วปิด-เปิดหน้าต่างนี้ใหม่\n');
    process.exit(1);
  });
  cf.on('exit', (code) => { console.log('cloudflared หยุดทำงาน (code ' + code + ')'); process.exit(code || 0); });
  const stop = () => { cf.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})();
