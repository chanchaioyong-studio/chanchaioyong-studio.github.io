@echo off
chcp 65001 >nul
cd /d "%~dp0"
title JamParty Online

where node >nul 2>nul
if errorlevel 1 (
  echo [X] ไม่พบ Node.js - ดาวน์โหลดได้ที่ https://nodejs.org แล้วติดตั้งก่อน
  pause
  exit /b
)

set "PATH=%PATH%;%ProgramFiles%\cloudflared;%ProgramFiles(x86)%\cloudflared;%LOCALAPPDATA%\Microsoft\WinGet\Links"
where cloudflared >nul 2>nul
if errorlevel 1 (
  echo กำลังติดตั้ง cloudflared ครั้งแรก...
  winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
)

node online.js
pause
