const { app, BrowserWindow, Menu, dialog, protocol, session } = require('electron');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

const origin = 'voxel://game';
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'",
};
protocol.registerSchemesAsPrivileged([{ scheme: 'voxel', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
app.setAppUserModelId('local.voxel.original');
app.commandLine.appendSwitch('force_high_performance_gpu');

function trusted(address) {
  try {
    const url = new URL(address);
    return url.protocol === 'voxel:' && url.host === 'game';
  } catch { return false; }
}

async function localResource(request) {
  const url = new URL(request.url);
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!trusted(request.url) || !['HEAD', 'GET'].includes(request.method)
      || !/^\/(?:index\.html|favicon\.svg|assets\/[\w.-]+)$/.test(file)) return new Response(null, { status: 404 });
  try {
    const bytes = await readFile(path.join(app.getAppPath(), 'dist', file.slice(1)));
    return new Response(request.method === 'HEAD' ? null : bytes, { headers: { ...headers, 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' } });
  } catch { return new Response(null, { status: 404 }); }
}

let win;
function createWindow() {
  win = new BrowserWindow({
    title: '体素引擎原始版', icon: path.join(__dirname, 'icon.ico'),
    width: 1440, height: 900, backgroundColor: '#10151c', show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false },
  });
  let scene;
  const openScene = async (next) => {
    if (scene === next) return;
    if (scene && await win.webContents.executeJavaScript('window.__engine?.editStats().count > 0')) {
      const result = await dialog.showMessageBox(win, {
        type: 'question', message: '切换场景会清除本次挖放的修改。继续吗？',
        buttons: ['留在当前场景', '切换场景'], defaultId: 0, cancelId: 0,
      });
      if (result.response !== 1) return;
    }
    scene = next;
    win.setTitle('体素引擎原始版 · ' + (scene === 'terrain' ? '无限地形' : '花园'));
    await win.loadURL(origin + (scene === 'terrain' ? '/?world=terrain' : '/'));
  };
  const switchScene = (next) => openScene(next).catch(error => {
    if (error.code !== 'ERR_ABORTED') dialog.showErrorBox('场景加载失败', String(error));
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '场景', submenu: [
      { label: '花园', accelerator: 'Ctrl+1', click: () => switchScene('garden') },
      { label: '无限地形', accelerator: 'Ctrl+2', click: () => switchScene('terrain') },
    ] },
    { label: '窗口', submenu: [{ label: '切换全屏', role: 'togglefullscreen', accelerator: 'F11' }] },
  ]));
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.shift) return;
    if (input.code !== 'Digit1' && input.code !== 'Digit2') return;
    event.preventDefault();
    if (!input.isAutoRepeat) switchScene(input.code === 'Digit2' ? 'terrain' : 'garden');
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (!trusted(url)) event.preventDefault(); });
  win.webContents.on('page-title-updated', event => event.preventDefault());
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  switchScene('garden');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    protocol.handle('voxel', localResource);
    const allowed = new Set(['pointerLock', 'fullscreen']);
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(trusted(contents.getURL()) && allowed.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_contents, permission, address) => trusted(address) && allowed.has(permission));
    createWindow();
  }).catch(error => { dialog.showErrorBox('体素引擎启动失败', String(error)); app.quit(); });
  app.on('window-all-closed', () => app.quit());
}
