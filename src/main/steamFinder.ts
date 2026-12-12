import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export interface SteamGameQuery {
  steamAppId?: string;
  title?: string;
  expectedExeName?: string;
}

export interface SteamGameFindResult {
  exePath: string;
  appId?: string;
  installDir: string;
}

const SKIP_DIRS = new Set([
  'redist',
  '_commonredist',
  'directx',
  'vcredist',
  'support',
  'crashreporter',
  '__installer',
  'easyanticheat',
  'battleye',
  'mono',
  '.git',
  'node_modules',
]);

const SKIP_EXE_PREFIXES = [
  'unins',
  'crash',
  'unitycrash',
  'dxsetup',
  'vcredist',
  'ue4prereq',
  'ueprereq',
  'vc_redist',
  'dotnet',
  'easyanticheat',
  'battleye',
];

function normalizeName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[®™©]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function queryRegValue(key: string, valueName: string): string | null {
  try {
    const out = execFileSync('reg', ['query', key, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
    });
    const re = new RegExp(`^\\s*${valueName}\\s+REG_\\w+\\s+(.+)$`, 'im');
    const m = out.match(re);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export function getSteamRootPaths(): string[] {
  const rawCandidates: Array<string | null> = [
    queryRegValue('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
    queryRegValue('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
    queryRegValue('HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'),
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam',
    'D:\\Steam',
    'E:\\Steam',
  ];

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of rawCandidates) {
    if (!raw) continue;
    const norm = path.normalize(raw.replace(/\//g, '\\').trim());
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    try {
      if (fs.existsSync(norm) && fs.statSync(norm).isDirectory()) {
        seen.add(key);
        roots.push(norm);
      }
    } catch {}
  }
  return roots;
}

export function getSteamLibraryDirs(): string[] {
  const seen = new Set<string>();
  const libs: string[] = [];

  const addLib = (dir: string) => {
    const norm = path.normalize(dir.replace(/\\\\/g, '\\').replace(/\//g, '\\').trim());
    const key = norm.toLowerCase();
    if (!norm || seen.has(key)) return;
    try {
      if (fs.existsSync(norm) && fs.statSync(norm).isDirectory()) {
        seen.add(key);
        libs.push(norm);
      }
    } catch {}
  };

  for (const root of getSteamRootPaths()) {
    addLib(root);
    for (const vdfRel of [path.join('steamapps', 'libraryfolders.vdf'), path.join('config', 'libraryfolders.vdf')]) {
      const vdfPath = path.join(root, vdfRel);
      if (!fs.existsSync(vdfPath)) continue;
      try {
        const text = fs.readFileSync(vdfPath, 'utf8');
        const pathRegex = /"path"\s+"([^"]+)"/gi;
        let m: RegExpExecArray | null;
        while ((m = pathRegex.exec(text)) !== null) {
          addLib(m[1]);
        }
      } catch {}
    }
  }

  for (const fallback of ['D:\\SteamLibrary', 'E:\\SteamLibrary', 'F:\\SteamLibrary']) {
    addLib(fallback);
  }

  return libs;
}

function parseAcfField(content: string, field: string): string | null {
  const re = new RegExp(`"${field}"\\s+"([^"]+)"`, 'i');
  const m = content.match(re);
  return m ? m[1].replace(/\\\\/g, '\\').trim() : null;
}

function findExecutableInDir(gameDir: string, expectedExeName?: string): string | null {
  const cleanExpected =
    expectedExeName && expectedExeName.trim() && expectedExeName.trim().toLowerCase() !== 'game.exe'
      ? expectedExeName.trim().toLowerCase()
      : '';

  const queue: Array<{ dir: string; depth: number }> = [{ dir: gameDir, depth: 0 }];
  const fallbackRootExes: string[] = [];

  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.exe')) {
        const lower = ent.name.toLowerCase();
        if (cleanExpected && lower === cleanExpected) {
          return full;
        }
        if (depth <= 1 && !SKIP_EXE_PREFIXES.some((p) => lower.startsWith(p))) {
          fallbackRootExes.push(full);
        }
      } else if (ent.isDirectory() && depth < 3) {
        if (!SKIP_DIRS.has(ent.name.toLowerCase())) {
          queue.push({ dir: full, depth: depth + 1 });
        }
      }
    }
  }

  // If exact expectedExeName was not matched (e.g. generic Game.exe), pick best non-utility exe
  if (!cleanExpected && fallbackRootExes.length > 0) {
    return fallbackRootExes[0];
  }

  return null;
}

export function findSteamGameExe(query: SteamGameQuery): SteamGameFindResult | null {
  const libs = getSteamLibraryDirs();
  if (libs.length === 0) return null;

  const targetAppId = (query.steamAppId || '').replace(/[^0-9]/g, '').trim();
  const targetTitleNorm = query.title ? normalizeName(query.title) : '';

  // 1. Exact AppID lookup via appmanifest_<appid>.acf
  if (targetAppId) {
    for (const lib of libs) {
      const acfPath = path.join(lib, 'steamapps', `appmanifest_${targetAppId}.acf`);
      if (!fs.existsSync(acfPath)) continue;
      try {
        const content = fs.readFileSync(acfPath, 'utf8');
        const installDirName = parseAcfField(content, 'installdir');
        if (!installDirName) continue;
        const installDir = path.join(lib, 'steamapps', 'common', installDirName);
        if (!fs.existsSync(installDir)) continue;
        const exePath = findExecutableInDir(installDir, query.expectedExeName) || findExecutableInDir(installDir);
        if (exePath) {
          return { exePath, appId: targetAppId, installDir };
        }
      } catch {}
    }
  }

  // 2. Manifest "name" lookup across all appmanifest_*.acf files
  if (targetTitleNorm) {
    for (const lib of libs) {
      const steamAppsDir = path.join(lib, 'steamapps');
      if (!fs.existsSync(steamAppsDir)) continue;
      let acfFiles: string[] = [];
      try {
        acfFiles = fs.readdirSync(steamAppsDir).filter((f) => /^appmanifest_\d+\.acf$/i.test(f));
      } catch {
        continue;
      }
      for (const f of acfFiles) {
        try {
          const content = fs.readFileSync(path.join(steamAppsDir, f), 'utf8');
          const acfName = parseAcfField(content, 'name');
          const installDirName = parseAcfField(content, 'installdir');
          const acfAppId = parseAcfField(content, 'appid') || f.match(/\d+/)?.[0];
          if (!acfName || !installDirName) continue;

          const acfNorm = normalizeName(acfName);
          if (
            acfNorm === targetTitleNorm ||
            (targetTitleNorm.length >= 5 && (acfNorm.includes(targetTitleNorm) || targetTitleNorm.includes(acfNorm)))
          ) {
            const installDir = path.join(steamAppsDir, 'common', installDirName);
            if (!fs.existsSync(installDir)) continue;
            const exePath = findExecutableInDir(installDir, query.expectedExeName) || findExecutableInDir(installDir);
            if (exePath) {
              return { exePath, appId: acfAppId, installDir };
            }
          }
        } catch {}
      }
    }
  }

  // 3. Fallback: scan common/<dir> matching expectedExeName directly (if acf missing/corrupt)
  if (query.expectedExeName && query.expectedExeName.toLowerCase() !== 'game.exe') {
    for (const lib of libs) {
      const commonDir = path.join(lib, 'steamapps', 'common');
      if (!fs.existsSync(commonDir)) continue;
      let dirs: fs.Dirent[];
      try {
        dirs = fs.readdirSync(commonDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        continue;
      }
      for (const d of dirs) {
        const installDir = path.join(commonDir, d.name);
        const exePath = findExecutableInDir(installDir, query.expectedExeName);
        if (exePath) {
          return { exePath, installDir };
        }
      }
    }
  }

  return null;
}
