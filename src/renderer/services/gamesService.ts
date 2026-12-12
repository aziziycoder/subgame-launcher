import type { LauncherGame, LauncherSubtitleVariant } from '../data/launcherGames';
import { fetchFromBackend } from './apiClient';

/**
 * Normalizes relative URLs (e.g. /images/...) to absolute HTTPS URLs so Electron can load them seamlessly.
 */
function toAbsoluteUrl(url?: string): string {
  if (!url) return 'https://www.subgame.uz/images/logo_doppi.png';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/')) return `https://www.subgame.uz${url}`;
  if (url.startsWith('./')) return `https://www.subgame.uz/${url.substring(2)}`;
  return `https://www.subgame.uz/${url}`;
}

/**
 * Admin panel bo'sh maydonlarni "-" bilan to'ldirib qo'yadi; ularni qiymat yo'q deb hisoblaymiz,
 * aks holda "-" fayl yoki exe nomi sifatida ishlatilib, o'yin "subtitrsiz" deb belgilanadi.
 */
function field(...values: any[]): string | undefined {
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const s = v.trim();
    if (s && !/^[-–—]+$/.test(s)) return s;
  }
  return undefined;
}

function extractSteamAppId(data: any, id: string): string | undefined {
  const links = data.officialStoreLinks || data.official_store_links;
  if (Array.isArray(links)) {
    for (const l of links) {
      const url = typeof l?.url === 'string' ? l.url : '';
      const m = url.match(/store\.steampowered\.com\/app\/(\d+)/i);
      if (m?.[1]) return m[1];
    }
  }
  const KNOWN_APP_IDS: Record<string, string> = {
    'assassins-creed-odyssey': '812140',
    'cyberpunk-2077': '1091500',
    'red-dead-redemption-2': '1174180',
    'mafia-definitive-edition': '1030840',
    'mafia-ii-definitive-edition': '1030830',
    'hollow-knight': '367520',
    'stray': '1332010',
    'a-plague-tale-innocence': '752590',
    'a-plague-tale-requiem': '1182900',
    'a-way-out': '1222700',
    'little-nightmares': '424840',
    'tomb-raider': '203160',
    'resident-evil-2-remake': '883710',
    'detroit-become-human': '1222140',
  };
  return KNOWN_APP_IDS[id];
}

/**
 * Fetch games list purely and dynamically from the backend for the Launcher.
 * 100% dynamic from the central database, no static array fallback.
 */
function mapRawGameToLauncherGame(data: any, fallbackId?: string): LauncherGame {
  const card = toAbsoluteUrl(data.cardImage || data.card_image || data.cover);
  const cov = toAbsoluteUrl(data.cover || data.cardImage || data.card_image);
  const id = data.id || data.slug || fallbackId || 'game';

  let targetFileName = field(data.targetFileName, data.target_file_name);
  let targetRelativeDir = field(data.targetRelativeDir, data.target_relative_dir);
  const rawExeName = field(data.defaultExeName, data.default_exe_name);
  let defaultExeName = rawExeName || 'Game.exe';
  let keyPrefix = field(data.keyPrefix, data.key_prefix) || 'SUB-GAME';
  let status = data.subtitleStatus || data.subtitle_status || data.status || 'Tayyor';
  let subtitleSize = field(data.subtitleSize, data.subtitle_size) || '1.5 MB';

  if (id === 'mafia-definitive-edition' || data.slug === 'mafia-definitive-edition') {
    targetFileName = targetFileName || 'stringtable_en.sds';
    targetRelativeDir = (targetRelativeDir || 'sds_retail/string_tables').replace(/[\\/]+$/, '');
    defaultExeName = defaultExeName || 'mafiadefinitiveedition.exe';
    keyPrefix = 'SUB-MAFI';
    status = 'Tayyor';
    subtitleSize = subtitleSize || '1.6 MB';
  }

  if (id === 'red-dead-redemption-2' || data.slug === 'red-dead-redemption-2') {
    targetFileName = targetFileName || 'rdr2-translator.xml,Translation.xml,rdr2-translator.asi,dinput8.dll,ScriptHookRDR2.dll';
    targetRelativeDir = '';
    defaultExeName = rawExeName || 'RDR2.exe';
    keyPrefix = 'SUB-RDR2';
    status = 'Tayyor';
    subtitleSize = subtitleSize || '20.0 MB';
  }

  const isStandalone = Boolean(
    data.isStandalone ||
    data.skipSubtitleInjection ||
    id === 'level-devil' ||
    data.slug === 'level-devil' ||
    !targetFileName ||
    targetFileName === defaultExeName ||
    targetFileName === 'Level Devil.exe'
  );

  const rawSubUrl = data.subtitleDownloadUrl || data.subtitle_download_url;
  const subUrl = rawSubUrl && rawSubUrl.startsWith('http') ? rawSubUrl : undefined;

  const hasDubbing = Boolean(data.hasDubbing || data.has_dubbing);
  const dubbingSize = field(data.dubbingSize, data.dubbing_size);
  const dubbingPrice = field(data.dubbingPrice, data.dubbing_price) || (hasDubbing ? 'Bepul' : undefined);
  const dubbingVersion = field(data.dubbingVersion, data.dubbing_version) || (hasDubbing ? 'v1.0.0' : undefined);
  const rawDubUrl = data.dubbingDownloadUrl || data.dubbing_download_url;
  const dubbingDownloadUrl = rawDubUrl && rawDubUrl.startsWith('http') ? rawDubUrl : undefined;

  const rawVariants = Array.isArray(data.variants) ? data.variants : [];
  const variants: LauncherSubtitleVariant[] = rawVariants
    .map((v: any, idx: number) => {
      const vUrl = v.subtitleDownloadUrl || v.subtitle_download_url;
      return {
        key: String(v.key || `variant-${idx + 1}`).trim(),
        label: String(v.label || v.key || `Versiya ${idx + 1}`).trim(),
        subtitleVersion: String(v.subtitleVersion || v.subtitle_version || data.subtitleVersion || 'v1.0.0').trim(),
        subtitleSize: field(v.subtitleSize, v.subtitle_size) || subtitleSize,
        subtitleDownloadUrl: vUrl && String(vUrl).startsWith('http') ? String(vUrl) : undefined,
        targetFileName: field(v.targetFileName, v.target_file_name) || targetFileName || '',
        targetRelativeDir: field(v.targetRelativeDir, v.target_relative_dir) ?? targetRelativeDir,
        defaultExeName: field(v.defaultExeName, v.default_exe_name) || defaultExeName,
        sortOrder: typeof v.sortOrder === 'number' ? v.sortOrder : (typeof v.sort_order === 'number' ? v.sort_order : idx),
        detectFilesPresent: Array.isArray(v.detectFilesPresent || v.detect_files_present) ? (v.detectFilesPresent || v.detect_files_present) : [],
        detectFilesAbsent: Array.isArray(v.detectFilesAbsent || v.detect_files_absent) ? (v.detectFilesAbsent || v.detect_files_absent) : [],
        detectFileSizes: (v.detectFileSizes || v.detect_file_sizes) && typeof (v.detectFileSizes || v.detect_file_sizes) === 'object'
          ? (v.detectFileSizes || v.detect_file_sizes)
          : {},
      };
    })
    .filter((v: LauncherSubtitleVariant) => Boolean(v.key && v.targetFileName))
    .sort((a: LauncherSubtitleVariant, b: LauncherSubtitleVariant) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

  return {
    id,
    slug: data.slug || id,
    title: data.title,
    cardImage: card,
    fallbackImage: card,
    cover: cov,
    status,
    version: data.subtitleVersion || data.subtitle_version || data.version || 'v1.0.0',
    keyPrefix,
    developer: data.developer || 'Noma‘lum',
    releaseYear: data.releaseYear || data.release_year || 2026,
    genres: data.genres || ['Sarguzasht'],
    description: data.shortDescription || data.short_description || data.description || '',
    subtitleSize,
    price: data.subtitlePrice || data.subtitle_price || data.price || 'Bepul',
    defaultExeName,
    targetFileName: isStandalone ? undefined : (targetFileName || undefined),
    targetRelativeDir: isStandalone ? undefined : (targetRelativeDir || undefined),
    subtitleDownloadUrl: isStandalone ? undefined : subUrl,
    isStandalone,
    skipSubtitleInjection: isStandalone,
    hasDubbing,
    dubbingSize,
    dubbingPrice,
    dubbingVersion,
    dubbingDownloadUrl,
    steamAppId: extractSteamAppId(data, id),
    variants: variants.length > 0 ? variants : undefined,
  };
}

/**
 * Fetch games list dynamically from the Django Backend.
 */
export async function fetchLauncherGames(): Promise<LauncherGame[]> {
  const backendGames = await fetchFromBackend<any[]>('api/v1/games/');
  if (backendGames && Array.isArray(backendGames)) {
    console.info(`[Launcher] Loaded ${backendGames.length} games directly from Django REST Backend.`);
    return backendGames.map((g) => mapRawGameToLauncherGame(g));
  }

  console.error('[Launcher] Failed to fetch games from the backend.');
  return [];
}

/**
 * Fetch a single game fresh from the backend (with current auth token) so newly
 * licensed download URLs are always available even if the catalog was loaded before login/purchase.
 */
export async function fetchLauncherGameBySlug(slug: string): Promise<LauncherGame | null> {
  const data = await fetchFromBackend<any>(`api/v1/games/${encodeURIComponent(slug)}/`);
  if (data && data.title) {
    return mapRawGameToLauncherGame(data, slug);
  }
  return null;
}
