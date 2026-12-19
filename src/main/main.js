const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { getQuota, shutdownQuota } = require("./quota-service");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// This small, mostly static window doesn't need a hardware compositing context.
app.disableHardwareAcceleration();

let mainWindow;
let tray;
let isAlwaysOnTop = true;
let ballOnly = false;
let fullSize = [390, 236];
let ballSize = 128;

function ballPreferencePath() {
  return path.join(app.getPath("userData"), "five-hour-ball.enabled");
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: ballOnly ? ballSize : fullSize[0],
    height: ballOnly ? ballSize : fullSize[1],
    minWidth: ballOnly ? 64 : 320,
    minHeight: ballOnly ? 64 : 194,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: isAlwaysOnTop,
    skipTaskbar: true,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.setAspectRatio(ballOnly ? 1 : 0);
  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.webContents.send("window:ballOnly", ballOnly);
  });
  mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"), {
    query: { view: ballOnly ? "ball" : "full" }
  });
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    placeWindowTopRight();
  });
}

function placeWindowTopRight() {
  if (!mainWindow) return;
  const display = screen.getPrimaryDisplay();
  const { width, height } = mainWindow.getBounds();
  const { workArea } = display;
  mainWindow.setBounds({
    x: workArea.x + workArea.width - width - 24,
    y: workArea.y + 24,
    width,
    height
  });
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, "tray.png"));
  tray = new Tray(icon);
  tray.setToolTip("Codex Quota Widget");
  rebuildTrayMenu();
  tray.on("click", toggleWindow);
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "显示/隐藏", click: toggleWindow },
      { label: "只显示 5 小时额度球", type: "checkbox", checked: ballOnly,
        click: item => setBallOnly(item.checked) },
      { label: "刷新额度", click: () => mainWindow?.webContents.send("quota:refresh") },
      {
        label: isAlwaysOnTop ? "取消置顶" : "置顶",
        click: () => setAlwaysOnTop(!isAlwaysOnTop)
      },
      { type: "separator" },
      { label: "退出", click: () => app.quit() }
    ])
  );
}

function setBallOnly(enabled) {
  const bounds = mainWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  if (enabled) fullSize = [bounds.width, bounds.height];
  else ballSize = Math.min(bounds.width, bounds.height);
  ballOnly = enabled;
  mainWindow.setMinimumSize(enabled ? 64 : 320, enabled ? 64 : 194);
  mainWindow.setAspectRatio(enabled ? 1 : 0);
  const [width, height] = enabled ? [ballSize, ballSize] : fullSize;
  const x = Math.max(area.x, Math.min(bounds.x + bounds.width - width, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  mainWindow.setBounds({ x, y, width, height });
  mainWindow.webContents.send("window:ballOnly", enabled);
  try {
    if (enabled) fs.writeFileSync(ballPreferencePath(), "");
    else fs.rmSync(ballPreferencePath(), { force: true });
  } catch (error) {
    console.warn("Could not save the tray display preference:", error.message);
  }
}

function setAlwaysOnTop(value) {
  isAlwaysOnTop = Boolean(value);
  if (mainWindow) {
    mainWindow.setAlwaysOnTop(isAlwaysOnTop);
    mainWindow.webContents.send("window:alwaysOnTopChanged", isAlwaysOnTop);
  }
  rebuildTrayMenu();
  return isAlwaysOnTop;
}

function toggleWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

app.on("before-quit", shutdownQuota);

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  ballOnly = fs.existsSync(ballPreferencePath());
  createWindow();
  createTray();

  ipcMain.handle("quota:get", async () => getQuota());
  ipcMain.handle("window:minimize", () => mainWindow?.hide());
  ipcMain.handle("window:close", () => app.quit());
  ipcMain.handle("window:alwaysOnTop:get", () => isAlwaysOnTop);
  ipcMain.handle("window:alwaysOnTop:set", (_event, value) => setAlwaysOnTop(value));
  ipcMain.handle("external:openCodex", () => {
    shell.openPath(path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin", "codex.exe"));
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", (event) => {
  event.preventDefault();
});
