const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { fork, execFileSync } = require('child_process');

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

  const serverPath = path.join(appDir, 'server.js');
  serverProcess = fork(serverPath, [], {
    cwd: appDir,
    env: {
      ...process.env,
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
    .box{text-align:center;padding:32px;border-radius:20px;background:rgba(30,41,59,.55);border:1px solid rgba(56,189,248,.22);box-shadow:0 20px 60px rgba(0,0,0,.45);}
    .sp{width:42px;height:42px;border:3px solid rgba(56,189,248,.2);border-top-color:#38bdf8;border-radius:50%;margin:0 auto 16px;animation:spin .85s linear infinite;}
    @keyframes spin{to{transform:rotate(360deg)}}
    h2{margin:0 0 8px;font-size:19px;font-weight:700;letter-spacing:.2px;}
    p{margin:0;font-size:13px;color:#94a3b8;}
  </style></head><body><div class="box"><div class="sp"></div><h2>Voxly Studio Pro</h2><p>Đang khởi động phòng thu AI 48kHz &amp; dịch phim...</p></div></body></html>`;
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

  const waitAndLoad = async (retries = 45) => {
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
  await startBackendServer();
  createWindow();

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await startBackendServer();
      createWindow();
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
