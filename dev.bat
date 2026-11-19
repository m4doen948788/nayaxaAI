@echo off
title Nayaxa AI Platform - Dev Launcher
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
echo   MENJALANKAN SERVICE NAYAXA...
echo   1. Backend Engine : http://localhost:6001
echo   2. Frontend Chat  : http://localhost:5173
echo ========================================================
echo.

:: Menjalankan Backend Engine di jendela terpisah
start "Nayaxa Engine (Port 6001)" cmd /k "cd /d "%~dp0Backend" && npm.cmd start"

:: Menjalankan Frontend Chat di jendela terpisah
start "Nayaxa Chat UI (Port 5173)" cmd /k "cd /d "%~dp0Frontend" && npm.cmd run dev"

echo [SELESAI] Seluruh layanan Nayaxa AI sedang berjalan di jendela masing-masing.
echo Anda dapat menutup jendela launcher ini jika sudah tidak diperlukan.
echo.
pause
