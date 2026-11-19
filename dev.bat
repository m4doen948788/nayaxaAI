@echo off
title Nayaxa AI Platform - Dev Environment
color 0b

echo ========================================================
echo          NAYAXA AI PLATFORM - DEV LAUNCHER
echo ========================================================
echo.

:: 1. Cleanup Stale Processes on Port 6001 (Backend) & 5173 (Frontend)
echo [1/3] Membersihkan port 6001 dan 5173 jika masih aktif...
powershell -Command "6001, 5173 | ForEach-Object { $p = Get-NetTCPConnection -LocalPort $_ -ErrorAction SilentlyContinue; if($p) { $p | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } } }"
timeout /t 1 >nul

:: 2. Check and Install Backend Dependencies
echo [2/3] Memeriksa dependensi Backend (Engine)...
if not exist "%~dp0Backend\node_modules" (
    echo [INSTALL] Folder node_modules Backend belum ada. Menjalankan npm install...
    cd /d "%~dp0Backend"
    call npm.cmd install
    if errorlevel 1 (
        echo [ERROR] Gagal melakukan npm install di Backend!
        pause
        exit /b 1
    )
) else (
    echo [OK] Dependensi Backend siap.
)

:: 3. Check and Install Frontend Dependencies
echo [3/3] Memeriksa dependensi Frontend (Chat UI)...
if not exist "%~dp0Frontend\node_modules" (
    echo [INSTALL] Folder node_modules Frontend belum ada. Menjalankan npm install...
    cd /d "%~dp0Frontend"
    call npm.cmd install
    if errorlevel 1 (
        echo [ERROR] Gagal melakukan npm install di Frontend!
        pause
        exit /b 1
    )
) else (
    echo [OK] Dependensi Frontend siap.
)

echo.
echo ========================================================
echo   MENJALANKAN LAYANAN DALAM 1 JENDELA CMD (RAM HEMAT)
echo   [ENGINE]   Backend Engine : http://localhost:6001
echo   [FRONTEND] Chat Web UI    : http://localhost:5173
echo ========================================================
echo.

cd /d "%~dp0"

:: Menjalankan Backend dan Frontend di jendela yang sama menggunakan concurrently
call npx.cmd concurrently -n "ENGINE,FRONTEND" -c "green,cyan" ^
  "cd /d \"%~dp0Backend\" && npm.cmd start" ^
  "cd /d \"%~dp0Frontend\" && npm.cmd run dev"

echo.
pause
