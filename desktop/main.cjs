// The game as a Windows program: the built web game (build/) in an Electron window.
// The files are served from the app itself through its own osbb:// address, which counts
// as a secure page (the microphone of the voice chat needs one), so the game runs offline.
const { app, BrowserWindow, Menu, net, protocol, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { writeFileSync } = require('node:fs');

const GAME = path.join(__dirname, 'game');
const ADDRESS = 'osbb://game/';

protocol.registerSchemesAsPrivileged([
  { scheme: 'osbb', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// Two copies would share one save, so a second launch only brings the first one forward.
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

function serve(request) {
  const url = new URL(request.url);
  const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const file = path.normalize(path.join(GAME, relative));
  if (!file.startsWith(GAME + path.sep)) return new Response('Not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString());
}

app.whenReady().then(() => {
  protocol.handle('osbb', serve);
  // Only the microphone (the voice chat) and full screen are ever asked for.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done) =>
    done(permission === 'media' || permission === 'fullscreen'),
  );
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: '#0c141a',
    title: 'ОСББ кінця світу',
    icon: path.join(__dirname, 'icon.ico'),
    show: !process.env.OSBB_SMOKE,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });
  // Links to other sites open in the browser, never in the game's window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ADDRESS)) {
      event.preventDefault();
      if (url.startsWith('https://')) void shell.openExternal(url);
    }
  });
  void win.loadURL(ADDRESS);
  if (process.env.OSBB_SMOKE) {
    // A check for the build script: the game must come up, then the program exits. A program
    // with a window has no console on Windows, so the report goes into the file named in OSBB_SMOKE.
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const report = await win.webContents.executeJavaScript(`({
            title: document.title,
            secure: window.isSecureContext,
            microphoneApi: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
            storage: (() => { try { localStorage.setItem('osbb.smoke', '1'); localStorage.removeItem('osbb.smoke'); return true; } catch { return false; } })(),
            screen: document.body.innerText.includes('ВИРУШИТИ В РЕЙД') || document.body.innerText.includes('Пропустити') ? 'game' : document.body.innerText.slice(0, 80),
          })`);
          writeFileSync(process.env.OSBB_SMOKE, JSON.stringify(report));
          app.exit(report.secure && report.storage && report.screen === 'game' ? 0 : 1);
        } catch (error) {
          writeFileSync(process.env.OSBB_SMOKE, 'failed: ' + error);
          app.exit(1);
        }
      }, 4000);
    });
  }
});

app.on('window-all-closed', () => app.quit());
