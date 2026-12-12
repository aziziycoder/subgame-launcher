import { app, BrowserWindow, ipcMain, dialog, shell, session } from 'electron';
import path from 'path';
import fs from 'fs';
import https from 'https';
import crypto from 'crypto';
import { spawn, execFileSync } from 'child_process';

const ALLOWED_UPDATE_HOSTS = new Set([
  'subgame.uz',
  'www.subgame.uz',
  'api.subgame.uz',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function isAllowedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && ALLOWED_UPDATE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
import { getHardwareId } from './hwid';
import { loadLicenseStore, activateLicense } from './license';
import { launchGameWithProtection, injectSubtitleFile, getSubtitleCacheDir, evaluateVariantRules } from './gameRunner';
import { findSteamGameExe } from './steamFinder';
import { getSubtitleRemovalInfo, removeSubtitles } from './subtitleRemover';
import { compareSemver, verifyPatchDir, readBlockedPatchVersions } from './patchVerify';

let mainWindow: BrowserWindow | null = null;

/**
 * To'liq (exe) yangilanishdan keyin userData/update ichida eski tez-yangilanish (UI patch) qolib ketsa,
 * launcher o'zini eski versiya deb ko'rsatadi va majburiy yangilanish cheksiz takrorlanadi.
 * Ilova versiyasidan eski bo'lgan UI patchni o'chirib tashlaymiz.
 */
function dropStaleUiPatch(): void {
  const updateDir = path.join(app.getPath('userData'), 'update');
  const verFile = path.join(updateDir, 'dist', 'version.json');
  try {
    if (!fs.existsSync(verFile)) return;
    const v = JSON.parse(fs.readFileSync(verFile, 'utf8'))?.version;
    if (!v || compareSemver(v, app.getVersion()) < 0) {
      fs.rmSync(updateDir, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn('Stale UI patch cleanup warning:', err);
  }
}

/** Portable launcher bo'lsa, foydalanuvchi ishga tushirgan asl .exe fayl yo'li */
function launcherExePath(): string {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

/**
 * 1.3.0 va undan eski launcherlar to'liq yangilanishni portable faylning o'rniga emas, %TEMP% dagi
 * vaqtinchalik nusxaga yozardi. Shunday ishga tushgan bo'lsak, o'zimizni ish stoliga saqlaymiz va
 * foydalanuvchiga bundan keyin shu fayldan ochishni aytamiz (aks holda eski fayl har safar yangilanish so'raydi).
 */
async function rescueFromTempLaunch(): Promise<void> {
  try {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE;
    if (!exe || !app.isPackaged) return;
    const tmp = path.resolve(app.getPath('temp')).toLowerCase();
    if (!path.resolve(exe).toLowerCase().startsWith(tmp)) return;

    const desktopExe = path.join(app.getPath('desktop'), 'SubGame Launcher.exe');
    if (path.resolve(desktopExe).toLowerCase() === path.resolve(exe).toLowerCase()) return;
    fs.copyFileSync(exe, desktopExe);
    await dialog.showMessageBox({
      type: 'info',
      title: 'SubGame Launcher yangilandi',
      message: `SubGame Launcher ${app.getVersion()} ga yangilandi.`,
      detail:
        "Yangi launcher ish stolingizga \"SubGame Launcher.exe\" nomi bilan saqlandi. Bundan keyin launcherni shu fayldan oching. Eski launcher faylini o'chirib tashlashingiz mumkin.",
      buttons: ['Tushunarli'],
    });
  } catch (err) {
    console.warn('Temp launch rescue warning:', err);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 1024,
    minHeight: 680,
    frame: false, // Frameless custom modern gaming UI
    backgroundColor: '#090d16',
    icon: path.join(app.getAppPath(), 'dist', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    title: 'SubGame Launcher',
  });

  const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  mainWindow.webContents.setUserAgent(CHROME_UA);

  // Prevent main window from navigating away to untrusted origins
  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl && navUrl.startsWith(devUrl)) return;
    if (navUrl.startsWith('file://')) return;
    event.preventDefault();
    if (isSafeHttpsUrl(navUrl)) {
      shell.openExternal(navUrl);
    }
  });

  // Handle Google OAuth Popups in Electron
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com') {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            width: 520,
            height: 680,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
            },
          },
        };
      }
      if (parsed.protocol === 'https:') {
        shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore malformed URLs
    }
    return { action: 'deny' };
  });

  // Check if running in dev mode
  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    // In production packaged app, check if a signed delta patch update exists in userData
    const indexPath = path.join(app.getAppPath(), 'dist', 'index.html');
    const userUpdateDist = path.join(app.getPath('userData'), 'update', 'dist');
    const userUpdateIndex = path.join(userUpdateDist, 'index.html');
    const patchesActive = app.isPackaged || process.env.SUBGAME_DEV_PATCHES === '1';
    let verifiedPatch = false;
    if (patchesActive && fs.existsSync(userUpdateIndex)) {
      try {
        const manifest = verifyPatchDir(userUpdateDist);
        if (compareSemver(manifest.version, app.getVersion()) > 0) {
          verifiedPatch = true;
        }
      } catch (verifyErr) {
        console.warn('Rejected unverified UI patch, removing:', verifyErr);
        try {
          fs.rmSync(path.join(app.getPath('userData'), 'update'), { recursive: true, force: true });
        } catch {}
      }
    }
    if (verifiedPatch) {
      mainWindow.loadFile(userUpdateIndex).catch((err) => {
        console.warn('Failed to load user update index, falling back to bundled:', err);
        mainWindow?.loadFile(indexPath);
      });
    } else {
      mainWindow.loadFile(indexPath);
    }
  }

  // Oyna ochildi: patchdan yuklangan bo'lsak, bootstrapga patch ishlayotganini bildiramiz
  mainWindow.webContents.once('did-finish-load', () => {
    globalThis.__subgameConfirmBoot?.();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['User-Agent'] = CHROME_UA;
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });

  dropStaleUiPatch();
  createWindow();
  void rescueFromTempLaunch();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC: Window Controls
ipcMain.on('window-control', (_, action: 'minimize' | 'maximize' | 'close') => {
  if (!mainWindow) return;
  if (action === 'minimize') mainWindow.minimize();
  else if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === 'close') {
    mainWindow.close();
  }
});

// IPC: Open External URL in default browser (HTTPS only)
ipcMain.on('open-external', (_, url: string) => {
  if (url && isSafeHttpsUrl(url)) {
    shell.openExternal(url);
  }
});

// IPC: Get Hardware ID
ipcMain.handle('get-hwid', () => {
  return getHardwareId();
});

// IPC: Get Saved Licenses
ipcMain.handle('get-licenses', () => {
  const store = loadLicenseStore();
  return store.licenses;
});

// IPC: Activate License Key
ipcMain.handle('activate-license', (_, { key, gameTitle }: { key: string; gameTitle: string }) => {
  return activateLicense(key, gameTitle);
});

// IPC: Select Game Executable File Dialog
ipcMain.handle('select-game-exe', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "O'yin ijro faylini (.exe) tanlang",
    properties: ['openFile'],
    filters: [{ name: 'Ijro fayllari (*.exe)', extensions: ['exe'] }],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

// IPC: Launch Game with Protection
ipcMain.handle('launch-game', async (_, config) => {
  const result = await launchGameWithProtection(config, (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game-status', status);
    }
  });
  return result;
});

// IPC: Install Subtitle Only
ipcMain.handle('install-subtitle', async (_, config) => {
  return injectSubtitleFile(config, (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game-status', status);
    }
  });
});

// IPC: O'chirishdan oldin nima o'chishi va qancha joy bo'shashini ko'rsatish
ipcMain.handle('get-subtitle-removal-info', (_, config) => getSubtitleRemovalInfo(config));

// IPC: O'zbekcha subtitrlarni kompyuterdan olib tashlash (litsenziya saqlanadi)
ipcMain.handle('remove-subtitle', (_, config, options?: { cacheOnly?: boolean }) =>
  removeSubtitles(config, Boolean(options?.cacheOnly))
);

// IPC: Get Installed Subtitle Version for a Game (and optional variant)
ipcMain.handle('get-subtitle-version', (_, gameId: string, variantKey?: string) => {
  try {
    if (!gameId) return null;
    const versionFile = path.join(getSubtitleCacheDir(gameId, variantKey), 'version.txt');
    if (fs.existsSync(versionFile)) {
      return fs.readFileSync(versionFile, 'utf8').trim();
    }
  } catch {}
  return null;
});

// IPC: Detect matching game variant from game folder
ipcMain.handle('detect-game-variants', (_, exePath: string, targetRelativeDir: string | undefined, variants: any[]) => {
  return evaluateVariantRules(exePath, targetRelativeDir, variants);
});

// IPC: Auto-find installed Steam game executable via registry + libraryfolders.vdf + appmanifest
ipcMain.handle('find-steam-game-exe', (_, query: { steamAppId?: string; title?: string; expectedExeName?: string }) => {
  return findSteamGameExe(query || {});
});

// IPC: Check if local dubbing files are present in the game folder
ipcMain.handle('check-local-dubbing', async (_, gameId: string, exePath: string) => {
  try {
    if (!exePath || !fs.existsSync(exePath)) {
      return { installed: false, totalBytes: 0 };
    }
    const gameDir = fs.statSync(exePath).isFile() ? path.dirname(exePath) : exePath;
    const markerPath = path.join(gameDir, '.subgame_dub_version');
    if (fs.existsSync(markerPath)) {
      return { installed: true, totalBytes: 0 };
    }
    return { installed: false, totalBytes: 0 };
  } catch {
    return { installed: false, totalBytes: 0 };
  }
});

// IPC: Open Game Folder in Explorer (local drive paths only, blocks UNC/SMB)
ipcMain.handle('open-game-folder', async (_, exePath: string) => {
  if (exePath && typeof exePath === 'string' && /^[a-zA-Z]:[\\/]/.test(exePath)) {
    const resolved = path.resolve(exePath);
    const dir = fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      shell.openPath(dir);
      return true;
    }
  }
  return false;
});

// IPC: Get Current App Version (checks for user patch version first)
ipcMain.handle('get-app-version', () => {
  try {
    const userVersionFile = path.join(app.getPath('userData'), 'update', 'dist', 'version.json');
    if (fs.existsSync(userVersionFile)) {
      const data = JSON.parse(fs.readFileSync(userVersionFile, 'utf8'));
      if (data && data.version) {
        return data.version;
      }
    }
  } catch (err) {
    console.warn('Could not read user update version:', err);
  }
  return app.getVersion();
});

// IPC: Yangilanish turini tanlash uchun ma'lumot (kichik patch yoki to'liq exe)
ipcMain.handle('get-update-info', () => ({
  builtinVersion: app.getVersion(),
  blockedPatchVersions: readBlockedPatchVersions(app.getPath('userData')),
}));

// IPC: Download Launcher Update with progress (Supports both .zip patch and .exe full update)
ipcMain.handle('download-update', async (_, downloadUrl: string) => {
  try {
    if (!downloadUrl || !isAllowedUpdateUrl(downloadUrl)) {
      return { success: false, error: 'Yangilanish manzili ruxsat etilmagan.' };
    }

    const isZip = downloadUrl.toLowerCase().includes('.zip');
    const updatesDir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const nonce = crypto.randomBytes(8).toString('hex');
    const destPath = isZip
      ? path.join(updatesDir, `SubGame-Patch-${nonce}.zip`)
      : path.join(updatesDir, `SubGame-Update-${nonce}.exe`);

    return await new Promise<{ success: boolean; tempPath?: string; error?: string }>((resolve) => {
      function doDownload(targetUrl: string, hops = 0) {
        if (hops > 5) {
          return resolve({ success: false, error: 'Juda ko‘p yo‘naltirish (redirect).' });
        }
        if (!isAllowedUpdateUrl(targetUrl)) {
          return resolve({ success: false, error: 'Yo‘naltirilgan manzil ruxsat etilmagan.' });
        }
        const req = https.get(targetUrl, { timeout: 30_000 }, (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const nextUrl = new URL(res.headers.location, targetUrl).toString();
            res.resume();
            return doDownload(nextUrl, hops + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return resolve({ success: false, error: `Server xatosi: HTTP ${res.statusCode}` });
          }

          const total = parseInt(res.headers['content-length'] || '0', 10);
          let transferred = 0;

          const fileStream = fs.createWriteStream(destPath);
          res.on('data', (chunk) => {
            transferred += chunk.length;
            const percent = total > 0 ? Math.round((transferred / total) * 100) : 0;
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('update-progress', { percent, transferred, total });
            }
          });

          res.pipe(fileStream);

          fileStream.on('finish', () => {
            fileStream.close();
            resolve({ success: true, tempPath: destPath });
          });

          fileStream.on('error', (err) => {
            try { fs.unlinkSync(destPath); } catch {}
            resolve({ success: false, error: err.message });
          });
        });

        req.on('timeout', () => {
          req.destroy(new Error('Yuklab olish vaqti tugadi.'));
        });

        req.on('error', (err) => {
          try { fs.unlinkSync(destPath); } catch {}
          resolve({ success: false, error: err.message });
        });
      }

      doDownload(downloadUrl);
    });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Yuklab olishda xatolik yuz berdi' };
  }
});

// IPC: Apply Update & Restart (Instant .zip extraction or PowerShell .exe swap)
ipcMain.handle('apply-update', async (_, tempPath: string) => {
  try {
    if (!tempPath || typeof tempPath !== 'string') {
      return { success: false, error: 'Yangilanish fayli noto‘g‘ri.' };
    }
    const updatesRoot = path.resolve(app.getPath('userData'), 'updates');
    const resolvedTemp = path.resolve(tempPath);
    if (!resolvedTemp.startsWith(updatesRoot + path.sep) || !fs.existsSync(resolvedTemp)) {
      return { success: false, error: 'Yangilanish fayli ruxsat etilgan papkada topilmadi.' };
    }

    // 1. Fast Delta Patch Update (.zip)
    if (resolvedTemp.toLowerCase().endsWith('.zip')) {
      const userData = app.getPath('userData');
      const updateDir = path.join(userData, 'update');
      const updateDistDir = path.join(updateDir, 'dist');
      const stagingDir = path.join(updateDir, 'staging');
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.mkdirSync(stagingDir, { recursive: true });

      let extracted = false;

      // Try tar.exe (native on modern Windows) using argument array — zero shell injection
      try {
        execFileSync('tar', ['-xf', resolvedTemp, '-C', stagingDir], { stdio: 'ignore', windowsHide: true });
        extracted = true;
      } catch {
        // Fallback to powershell Expand-Archive
      }

      if (!extracted) {
        execFileSync(
          'powershell',
          ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:SG_ZIP -DestinationPath $env:SG_DEST -Force'],
          {
            env: { ...process.env, SG_ZIP: resolvedTemp, SG_DEST: stagingDir },
            stdio: 'ignore',
            windowsHide: true,
          }
        );
      }

      // Faqat imzosi to'g'ri patchni o'rnatamiz; aks holda to'liq yangilanishga o'tiladi
      try {
        const manifest = verifyPatchDir(stagingDir);
        if (compareSemver(manifest.version, app.getVersion()) <= 0) throw new Error('patch is not newer');
      } catch (verifyErr: any) {
        console.warn('Patch rejected:', verifyErr?.message);
        fs.rmSync(stagingDir, { recursive: true, force: true });
        try { fs.unlinkSync(resolvedTemp); } catch {}
        return {
          success: false,
          fallbackToFull: true,
          error: "Kichik yangilanishni o'rnatib bo'lmadi. To'liq yangilanish yuklab olinadi.",
        };
      }

      fs.rmSync(updateDistDir, { recursive: true, force: true });
      fs.renameSync(stagingDir, updateDistDir);
      try { fs.unlinkSync(path.join(updateDir, 'boot-pending')); } catch {}

      try { fs.unlinkSync(resolvedTemp); } catch {}

      // Fast relaunch directly into the updated UI
      app.relaunch();
      setTimeout(() => {
        app.quit();
      }, 300);

      return { success: true };
    }

    // 2. Full .exe update (fallback)
    const currentExe = launcherExePath();
    const oldPid = process.pid;

    const psCommand = [
      `$oldPid = ${oldPid};`,
      '$temp = $env:SG_TEMP;',
      '$dest = $env:SG_DEST;',
      'Wait-Process -Id $oldPid -Timeout 20 -ErrorAction SilentlyContinue;',
      '$deadline = (Get-Date).AddSeconds(30);',
      'while (((Get-Date) -lt $deadline) -and (Get-Process | Where-Object { $_.Path -eq $dest })) { Start-Sleep -Milliseconds 500; }',
      '$ok = $false;',
      'for ($i = 0; ($i -lt 30) -and (-not $ok); $i++) { try { Copy-Item -LiteralPath $temp -Destination $dest -Force -ErrorAction Stop; $ok = $true; } catch { Start-Sleep -Seconds 1; } }',
      'if ($ok) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue; Start-Process -FilePath $dest; } else { Start-Process -FilePath $temp; }',
    ].join(' ');

    const child = spawn('powershell', ['-WindowStyle', 'Hidden', '-NoProfile', '-Command', psCommand], {
      env: { ...process.env, SG_TEMP: resolvedTemp, SG_DEST: currentExe },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    setTimeout(() => {
      app.quit();
    }, 200);

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Yangilanishni qo‘llashda xatolik' };
  }
});
