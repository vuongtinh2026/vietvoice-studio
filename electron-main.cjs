const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { fork, spawn, execFileSync } = require('child_process');

let mainWindow = null;
let serverProcess = null;
let activePort = Number(process.env.PORT || 0) || 0;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function findFreePort(startPort = 38420) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => {
      resolve(findFreePort(startPort + 1));
    });
    srv.listen(startPort, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isServerRunning(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/license/status`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(700, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveBundledPython(appDir, runtimeDir) {
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(runtimeDir, 'runtime', 'python', 'python.exe'),
        path.join(appDir, 'runtime', 'python', 'python.exe'),
        path.join(appDir, 'venv', 'Scripts', 'python.exe')
      ]
    : [
        path.join(runtimeDir, 'runtime', 'python', 'bin', 'python3'),
        path.join(appDir, 'runtime', 'python', 'bin', 'python3'),
        path.join(appDir, 'venv', 'bin', 'python3')
      ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function setSplashStatus(msg) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const safe = JSON.stringify(String(msg || ''));
  mainWindow.webContents.executeJavaScript(
    `var el=document.getElementById('voxly-splash-status');if(el)el.textContent=${safe};`
  ).catch(() => {});
}

function ensurePythonDeps(appDir, dataDir, runtimeDir) {
  return new Promise((resolve) => {
    const pyBin = resolveBundledPython(appDir, runtimeDir);
    const siteDir = path.join(dataDir, 'py_site');
    const reqFile = path.join(appDir, 'requirements.txt');
    if (!pyBin || !fs.existsSync(reqFile)) {
      return resolve({});
    }

    const sep = process.platform === 'win32' ? ';' : ':';
    const extraEnv = {
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8'
    };
    if (fs.existsSync(siteDir)) {
      extraEnv.PYTHONPATH = process.env.PYTHONPATH ? `${siteDir}${sep}${process.env.PYTHONPATH}` : siteDir;
    }

    const checkArgs = ['-c', 'import vieneu, faster_whisper, yt_dlp, librosa, opencc'];
    try {
      execFileSync(pyBin, checkArgs, { env: { ...process.env, ...extraEnv }, stdio: 'ignore', timeout: 15000 });
      return resolve(extraEnv);
    } catch {}

    // Auto-install required AI packages on first launch into writable userData/py_site!
    try {
      fs.mkdirSync(siteDir, { recursive: true });
    } catch {}
    extraEnv.PYTHONPATH = process.env.PYTHONPATH ? `${siteDir}${sep}${process.env.PYTHONPATH}` : siteDir;

    setSplashStatus('Lần đầu mở trên máy mới: đang tự tải thư viện giọng nói AI & Whisper (~1–2 phút)...');
    const pipProc = spawn(
      pyBin,
      ['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--target', siteDir, '-r', reqFile],
      {
        cwd: appDir,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );

    const onLog = (chunk) => {
      const lines = String(chunk || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const last = lines[lines.length - 1];
      if (last) {
        setSplashStatus(`Đang cài thư viện AI: ${last.slice(0, 72)}`);
      }
    };
    pipProc.stdout.on('data', onLog);
    pipProc.stderr.on('data', onLog);

    pipProc.on('close', (code) => {
      if (code === 0) {
        setSplashStatus('Cài đặt thư viện AI hoàn tất! Đang mở Voxly Studio...');
      } else {
        setSplashStatus('Đang khởi động Voxly Studio (một số gói có thể cần kiểm tra mạng)...');
      }
      resolve(extraEnv);
    });
    pipProc.on('error', () => resolve(extraEnv));
  });
}

async function startBackendServer() {
  if (!activePort) {
    activePort = await findFreePort(38420);
  }
  const daemonPort = await findFreePort(activePort + 100);
  const already = await isServerRunning(activePort);
  if (already) return;

  const appDir = __dirname;
  const dataDir = app.isPackaged ? app.getPath('userData') : __dirname;
  const runtimeDir = app.isPackaged ? process.resourcesPath : __dirname;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {}

  const pyExtraEnv = await ensurePythonDeps(appDir, dataDir, runtimeDir);

  const serverPath = path.join(appDir, 'server.js');
  serverProcess = fork(serverPath, [], {
    cwd: appDir,
    env: {
      ...process.env,
      ...pyExtraEnv,
      PORT: String(activePort),
      FREE_DAEMON_PORT: String(daemonPort),
      VOXLY_APP_DIR: appDir,
      VOXLY_DATA_DIR: dataDir,
      VOXLY_RUNTIME_DIR: runtimeDir
    },
    stdio: 'inherit'
  });

  serverProcess.on('exit', (code) => {
    serverProcess = null;
    if (code && code !== 0) {
      console.error(`[Voxly Desktop] Backend server exited with code ${code}`);
    }
  });
}

function killServerProcess() {
  if (!serverProcess || !serverProcess.pid) return;
  const pid = serverProcess.pid;
  serverProcess = null;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    try { process.kill(pid); } catch {}
  }
}

function splashHtmlDataUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1022;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
    .box{text-align:center;max-width:480px;padding:32px;border-radius:20px;background:rgba(30,41,59,.55);border:1px solid rgba(56,189,248,.22);box-shadow:0 20px 60px rgba(0,0,0,.45);}
    .sp{width:42px;height:42px;border:3px solid rgba(56,189,248,.2);border-top-color:#38bdf8;border-radius:50%;margin:0 auto 16px;animation:spin .85s linear infinite;}
    @keyframes spin{to{transform:rotate(360deg)}}
    h2{margin:0 0 8px;font-size:19px;font-weight:700;letter-spacing:.2px;}
    p{margin:0;font-size:13px;color:#94a3b8;line-height:1.45;}
  </style></head><body><div class="box"><div class="sp"></div><h2>Voxly Studio Pro</h2><p id="voxly-splash-status">Đang khởi động phòng thu AI 48kHz &amp; dịch phim...</p></div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function createWindow() {
  const iconPng = path.join(__dirname, 'build', 'icon.png');
  const fallbackIcon = path.join(__dirname, 'favicon.png');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    title: 'Voxly Studio — Phòng Thu Giọng Nói AI & Dịch Phim 48kHz',
    backgroundColor: '#0b1022',
    icon: fs.existsSync(iconPng) ? iconPng : fallbackIcon,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    },
    autoHideMenuBar: true
  });

  mainWindow.loadURL(splashHtmlDataUrl());
}

async function waitAndLoadServer() {
  const waitAndLoad = async (retries = 60) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const ready = await isServerRunning(activePort);
    if (ready) {
      mainWindow.loadURL(`http://127.0.0.1:${activePort}`);
    } else if (retries > 0) {
      setTimeout(() => waitAndLoad(retries - 1), 350);
    } else {
      dialog.showErrorBox(
        'Voxly Studio',
        'Không thể khởi động máy chủ nội bộ. Vui lòng tắt phần mềm diệt virus chặn cổng cục bộ hoặc mở lại ứng dụng.'
      );
    }
  };
  waitAndLoad();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  createWindow();
  await startBackendServer();
  waitAndLoadServer();

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      await startBackendServer();
      waitAndLoadServer();
    }
  });
});

app.on('window-all-closed', () => {
  killServerProcess();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  killServerProcess();
});
