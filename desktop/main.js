// CU Orbit desktop wrapper. The app itself is the same web portal the
// browser and mobile apps talk to — this just gives it a real OS presence:
// a taskbar/dock icon, a tray icon that keeps it running in the background,
// native desktop notifications (Electron's Chromium implements the Web
// Notifications API the portal already calls, so this is "free" — no portal
// code change needed), and silent auto-update so a new release reaches
// everyone without anyone re-downloading an installer by hand.

const { app, BrowserWindow, Tray, Menu, nativeImage, Notification } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');

const PORTAL_URL = 'https://letsconnect.cutm.ac.in/portal';

let mainWindow = null;
let tray = null;
// Set once the user actually chooses Quit from the tray menu (or the OS is
// shutting down) — distinguishes that from clicking the window's own close
// button, which should minimize to tray instead of exiting, same as Slack's
// desktop app.
let isQuitting = false;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1180,
        height: 780,
        minWidth: 760,
        minHeight: 560,
        icon: path.join(__dirname, 'build', 'icon.png'),
        title: "Let's Connect",
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
        },
        show: false,
    });

    mainWindow.loadURL(PORTAL_URL);
    mainWindow.once('ready-to-show', () => mainWindow.show());

    // Close (the X button) hides to tray instead of quitting — the whole
    // point of the tray icon is that the app keeps running in the
    // background so it can still show notifications and auto-update.
    mainWindow.on('close', (event) => {
        if (isQuitting) return;
        event.preventDefault();
        mainWindow.hide();
    });

    // Links the portal opens in a new tab (e.g. an external OAuth consent
    // screen, a shared link) should open in the OS's real browser, not spawn
    // a second chromeless Electron window with no nav controls.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        require('electron').shell.openExternal(url);
        return { action: 'deny' };
    });
}

function createTray() {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip("Let's Connect");
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open Let\'s Connect', click: () => { mainWindow.show(); mainWindow.focus(); } },
        { type: 'separator' },
        { label: 'Quit', click: () => { isQuitting = true; app.quit(); } },
    ]));
    tray.on('click', () => { mainWindow.isVisible() ? mainWindow.focus() : mainWindow.show(); });
}

// Checks on launch and every 4 hours — frequent enough that a release
// reaches everyone within a work day, not so frequent it hammers the
// update feed. electron-updater downloads silently in the background;
// only the "ready to restart" step asks the user anything.
function setupAutoUpdate() {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-downloaded', (info) => {
        if (Notification.isSupported()) {
            new Notification({
                title: 'An update is ready',
                body: `Let's Connect ${info.version} will finish installing the next time the app restarts.`,
            }).show();
        }
    });
    autoUpdater.on('error', (err) => {
        console.error('[auto-update]', err == null ? 'unknown' : (err.stack || err).toString());
    });

    autoUpdater.checkForUpdatesAndNotify();
    setInterval(() => autoUpdater.checkForUpdatesAndNotify(), 4 * 60 * 60 * 1000);
}

app.whenReady().then(() => {
    createWindow();
    createTray();
    setupAutoUpdate();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
        else mainWindow.show();
    });
});

app.on('before-quit', () => { isQuitting = true; });

// Unlike a normal app, this one is meant to keep running in the tray after
// every window is closed (Windows/Linux would otherwise quit here) — macOS
// already behaves this way by default, so this only changes the other two.
app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
});
