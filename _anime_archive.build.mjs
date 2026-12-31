#!/usr/bin/env node
/**
 * 碧蓝航线（Azur Lane）清单适配器
 *
 * 从 AzurLaneTools 的公开数据 CDN 读取：
 *   {CDN}/data/{option,ship,skin,new}.json
 * 生成 Anime Archive Manifest v1（默认输出到仓库根目录，供 pages 分支发布）：
 *   _anime_archive.manifest.json
 *   _anime_archive/ship/_index.json
 *   _anime_archive/skin/_index.json
 *   _anime_archive/ship/{id}.json
 *   _anime_archive/skin/{id}.json
 *
 * 图标只使用已确认可用的 {CDN}/shipicon/{painting}.png，不打包、不代理图片。
 * 仅依赖 Node 18+ 内置模块与全局 fetch。
 */
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = SCRIPT_DIR;
const DEFAULT_OUT_DIR = REPO_ROOT;
const OFFLINE_DATA_DIR = path.join(REPO_ROOT, '.research', 'azur');

const CDN_ORIGIN = 'https://pub-85b4b8af407244bc8f1502127fc530c3.r2.dev';
const DATA_DIR_URL = `${CDN_ORIGIN}/data`;
const ASSET_BASE_URI = `${CDN_ORIGIN}/`;
const SOURCE_FILES = ['option', 'ship', 'skin', 'new'];
const METADATA_REL = '_anime_archive.manifest.json';
const SHARD_DIR = '_anime_archive';
const SHARD_REL = (category) => `${SHARD_DIR}/${category}/_index.json`;
const ITEM_REL = (category, id) => `${SHARD_DIR}/${category}/${id}.json`;
const ITEM_ID_RE = /^[A-Za-z0-9_.@-]+$/;
const ITEM_CATEGORIES = ['ship', 'skin'];

const SCHEMA_VERSION = 1;
const GAME_ID = 'azur-lane';
const GAME_NAME_I18N = { 'zh-CN': '碧蓝航线', 'en-US': 'Azur Lane' };
const SUPPORTED_LOCALES = ['zh-CN'];
const SHIP_CATEGORY = {
  key: 'ship',
  name_i18n: { 'zh-CN': '舰船', 'en-US': 'Ships' },
};
const SKIN_CATEGORY = {
  key: 'skin',
  name_i18n: { 'zh-CN': '换装', 'en-US': 'Skins' },
};
const SKIN_TYPE_ORDER = { 默认: 0, 换装: 1, 改造: 2, 誓约: 3 };
const SKIN_TYPES = Object.keys(SKIN_TYPE_ORDER);

const DEFAULT_HEAD_SAMPLE = 8;
const MAX_HEAD_SAMPLE = 20;
const USER_AGENT = 'anime-archive-azur-adapter/1.0 (+https://github.com/leililei/anime-archive)';

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

function log(message) {
  process.stdout.write(`[azur] ${message}\n`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function displayPath(target) {
  const relative = path.relative(process.cwd(), target);
  if (relative === '') return '.';
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  return target;
}

function helpText() {
  return [
    '用法：node _anime_archive.build.mjs [选项]',
    '',
    '默认行为：从公开 CDN 拉取 option/ship/skin/new.json，生成',
    '_anime_archive.manifest.json、_anime_archive/{category}/_index.json 与',
    '{category}/{id}.json 详情文件，校验实际产物，并抽样 8 个图标 URL 做 HEAD 检查。',
    '',
    '选项：',
    '  --check             只检查不写入；现有产物不是最新（或结构无效）时退出码为 1',
    '  --offline           不访问网络：改用本地数据目录（默认 .research/azur），并跳过 HEAD 抽检',
    '  --data-dir <dir>    从本地目录读取 option.json、ship.json、skin.json、new.json',
    '  --out-dir <dir>     输出目录，默认仓库根目录（pages 分支的发布目录）',
    '  --head-sample <n>   抽样 n 个图标 URL 做 HEAD 检查（默认 8，范围 0–20；0 表示关闭）',
    '  --no-image-check    等同 --head-sample 0',
    '  -h, --help          显示本帮助',
    '',
    '路径类参数相对当前工作目录解析。--offline 未同时给出 --data-dir 时使用',
    '<仓库>/.research/azur（研究缓存，未提交到 git）。',
    '',
    '退出码：0 成功或已是最新；1 源数据、校验、图片或过期失败；2 命令行用法错误。',
    '示例：',
    '  node _anime_archive.build.mjs',
    '  node _anime_archive.build.mjs --check',
    '  node _anime_archive.build.mjs --check --offline',
    '  node _anime_archive.build.mjs --data-dir .research/azur --out-dir .tmp/azur --check --offline',
  ].join('\n');
}

function parseHeadSample(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new CliError(`--head-sample 需要 0–${MAX_HEAD_SAMPLE} 的整数，收到：${raw}`, 2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_HEAD_SAMPLE) {
    throw new CliError(`--head-sample 需在 0–${MAX_HEAD_SAMPLE} 之间，收到：${raw}`, 2);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    check: false,
    offline: false,
    dataDir: null,
    outDir: DEFAULT_OUT_DIR,
    headSample: DEFAULT_HEAD_SAMPLE,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let name = raw;
    let inlineValue = null;
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      if (eq !== -1) {
        name = raw.slice(0, eq);
        inlineValue = raw.slice(eq + 1);
      }
    }
    const rejectValue = () => {
      if (inlineValue !== null) throw new CliError(`选项 ${name} 不接受参数值`, 2);
    };
    const takeValue = () => {
      if (inlineValue !== null) {
        if (inlineValue === '') throw new CliError(`选项 ${name} 缺少参数值`, 2);
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new CliError(`选项 ${name} 缺少参数值`, 2);
      }
      i += 1;
      return next;
    };

    switch (name) {
      case '-h':
      case '--help':
        rejectValue();
        opts.help = true;
        break;
      case '--check':
        rejectValue();
        opts.check = true;
        break;
      case '--offline':
        rejectValue();
        opts.offline = true;
        break;
      case '--no-image-check':
        rejectValue();
        opts.headSample = 0;
        break;
      case '--data-dir':
        opts.dataDir = path.resolve(process.cwd(), takeValue());
        break;
      case '--out-dir':
        opts.outDir = path.resolve(process.cwd(), takeValue());
        break;
      case '--head-sample':
        opts.headSample = parseHeadSample(takeValue());
        break;
      default:
        throw new CliError(`未知参数：${raw}。使用 --help 查看用法。`, 2);
    }
  }

  if (opts.offline) {
    if (!opts.dataDir) opts.dataDir = OFFLINE_DATA_DIR;
    opts.headSample = 0;
  }
  return opts;
}

/* -------------------------------------------------------------------------- */
/* 通用校验工具                                                                 */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isI18nText(value) {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([locale, text]) => isNonEmptyString(locale) && isNonEmptyString(text));
}

function isGameId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(value);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * JSON.parse 会静默丢弃同一对象中的重复 key（例如 ship.json 里写了两次 "duwei"）。
 * 这里在 JSON.parse 成功之后再做一次只关心结构的扫描：同一对象内重复出现的 key
 * 直接报错，避免源数据条目被悄悄吞掉。所有语义仍由 JSON.parse 与后续校验负责。
 */
function assertNoDuplicateKeys(text, label) {
  let index = 0;
  const duplicates = [];

  const fail = (reason) => {
    throw new CliError(`${label} 无法解析以检查重复 key：${reason}`);
  };
  const skipWhitespace = () => {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const readString = () => {
    if (text[index] !== '"') fail('期望字符串');
    const start = index;
    index += 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        return JSON.parse(text.slice(start, index));
      }
      index += 1;
    }
    return fail('字符串未闭合');
  };
  const readValue = (path) => {
    skipWhitespace();
    const char = text[index];
    if (char === '{') return readObject(path);
    if (char === '[') return readArray(path);
    if (char === '"') {
      readString();
      return undefined;
    }
    const start = index;
    while (index < text.length && !/[\s,\]}]/.test(text[index])) index += 1;
    if (index === start) return fail(`缺少值（${path || '$'}）`);
    return undefined;
  };
  const readObject = (path) => {
    index += 1; // {
    skipWhitespace();
    if (text[index] === '}') {
      index += 1;
      return undefined;
    }
    const seen = new Set();
    while (index < text.length) {
      skipWhitespace();
      const key = readString();
      const keyPath = path ? `${path}.${key}` : key;
      if (seen.has(key)) duplicates.push(keyPath);
      seen.add(key);
      skipWhitespace();
      if (text[index] !== ':') fail(`对象成员 ${key} 后缺少冒号`);
      index += 1;
      readValue(keyPath);
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return undefined;
      }
      return fail(`对象成员 ${key} 之后应为 , 或 }`);
    }
    return fail('对象未闭合');
  };
  const readArray = (path) => {
    index += 1; // [
    skipWhitespace();
    if (text[index] === ']') {
      index += 1;
      return undefined;
    }
    let position = 0;
    while (index < text.length) {
      readValue(`${path}[${position}]`);
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        position += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return undefined;
      }
      return fail('数组元素之后应为 , 或 ]');
    }
    return fail('数组未闭合');
  };

  skipWhitespace();
  readValue('');
  skipWhitespace();
  if (index !== text.length) fail('JSON 结尾存在多余内容');
  if (duplicates.length > 0) {
    const shown = duplicates.slice(0, 10).join('、');
    const more = duplicates.length > 10 ? ` 等 ${duplicates.length} 处` : '';
    throw new CliError(`${label} 中存在重复的 JSON key：${shown}${more}`);
  }
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => jsonEqual(value, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sampleIds(ids, limit = 5) {
  const shown = ids.slice(0, limit).join('、');
  return ids.length > limit ? `${shown} 等` : shown;
}

function expectObject(value, label) {
  if (!isPlainObject(value)) throw new CliError(`${label} 必须是 JSON 对象`);
  return value;
}

function requireField(object, key, label) {
  if (!Object.prototype.hasOwnProperty.call(object, key)) {
    throw new CliError(`${label} 缺少字段 ${key}`);
  }
  return object[key];
}

function readName(value, label) {
  if (typeof value !== 'string') throw new CliError(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new CliError(`${label} 不能为空`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new CliError(`${label} 含控制字符`);
  return trimmed;
}

const SAFE_KEY_RE = /^[A-Za-z0-9_.-]+$/;

function assertSafeKey(key, label) {
  if (typeof key !== 'string' || !SAFE_KEY_RE.test(key) || key === '.' || key === '..') {
    throw new CliError(
      `${label} ${JSON.stringify(key)} 含不支持的字符；仅允许字母、数字、_、.、-，且不能是 . 或 ..`,
    );
  }
}

function readPainting(value, label) {
  if (typeof value !== 'string' || !SAFE_KEY_RE.test(value) || value === '.' || value === '..') {
    throw new CliError(
      `${label} 必须是安全的文件名（仅允许字母、数字、_、.、-，且不能是 . 或 ..），收到：${JSON.stringify(value)}`,
    );
  }
  return value;
}

const ICON_PATH_RE = /^shipicon\/([A-Za-z0-9_.-]+)\.png$/;

function iconUri(painting) {
  return `shipicon/${encodeURIComponent(painting)}.png`;
}

/** 返回合法相对图标 URI 对应的 painting；不合法返回 null。 */
function paintingFromIconUri(value) {
  if (typeof value !== 'string') return null;
  const match = ICON_PATH_RE.exec(value);
  if (!match) return null;
  const painting = match[1];
  if (painting === '.' || painting === '..') return null;
  return painting;
}

function resolveAssetUrl(uri) {
  return new URL(uri, ASSET_BASE_URI).href;
}

/* -------------------------------------------------------------------------- */
/* 数据源读取                                                                   */
/* -------------------------------------------------------------------------- */

async function fetchJson(url, label) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(30000),
      });
      if (response.ok) {
        const text = stripBom(await response.text());
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          throw new CliError(`${label} 不是合法 JSON（${url}）：${error.message}`);
        }
        assertNoDuplicateKeys(text, label);
        return parsed;
      }
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status !== 429 && response.status < 500) {
        throw new CliError(`${label} 获取失败：${url} 返回 HTTP ${response.status}`);
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      lastError = error;
    }
    if (attempt === 1) await delay(600);
  }
  throw new CliError(`${label} 获取失败：${url}（${lastError ? lastError.message : '未知错误'}）`);
}

async function readLocalJson(file, label) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new CliError(
        `找不到本地数据文件：${file}（${label}）。请检查 --data-dir；--offline 默认使用 ${OFFLINE_DATA_DIR}。`,
      );
    }
    throw new CliError(`读取 ${file} 失败：${error.message}`);
  }
  const stripped = stripBom(text);
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    throw new CliError(`${file} 不是合法 JSON：${error.message}`);
  }
  assertNoDuplicateKeys(stripped, label);
  return parsed;
}

async function loadSourceData(opts) {
  const raw = {};
  if (opts.dataDir) {
    for (const name of SOURCE_FILES) {
      raw[name] = await readLocalJson(path.join(opts.dataDir, `${name}.json`), `${name}.json`);
    }
    return { raw, label: `本地目录 ${displayPath(opts.dataDir)}` };
  }
  const loaded = await Promise.all(
    SOURCE_FILES.map(async (name) => {
      const value = await fetchJson(`${DATA_DIR_URL}/${name}.json`, `${name}.json`);
      return [name, value];
    }),
  );
  for (const [name, value] of loaded) raw[name] = value;
  return { raw, label: `CDN ${DATA_DIR_URL}/` };
}

/* -------------------------------------------------------------------------- */
/* 源数据 -> 规范条目                                                           */
/* -------------------------------------------------------------------------- */

/**
 * option.json 的每个枚举是 [id 或 [id...], 中文名]。
 * type 目前存在一项多 id（风帆：22/23/24），不能假设 id 总是单个数字。
 */
function parseOptions(raw) {
  const root = expectObject(raw, 'option.json');
  const maps = {};
  for (const group of ['type', 'rarity', 'nationality']) {
    const label = `option.json 的 ${group}`;
    const entries = root[group];
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new CliError(`${label} 必须是非空数组`);
    }
    const map = new Map();
    entries.forEach((entry, index) => {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new CliError(`${label}[${index}] 必须是 [id 或 [id...], 名称] 二元组`);
      }
      const [rawIds, rawName] = entry;
      const ids = Array.isArray(rawIds) ? rawIds : [rawIds];
      if (ids.length === 0) throw new CliError(`${label}[${index}] 的 id 列表为空`);
      const name = readName(rawName, `${label}[${index}] 的名称`);
      for (const id of ids) {
        if (
          (typeof id !== 'number' && typeof id !== 'string') ||
          (typeof id === 'number' && !Number.isFinite(id)) ||
          (typeof id === 'string' && id.trim() === '')
        ) {
          throw new CliError(`${label}[${index}] 含无效枚举 id：${JSON.stringify(id)}`);
        }
        const key = String(id);
        if (map.has(key)) {
          throw new CliError(
            `${label} 的枚举 id ${JSON.stringify(id)} 重复（${JSON.stringify(map.get(key))} / ${JSON.stringify(name)}）`,
          );
        }
        map.set(key, name);
      }
    });
    maps[group] = map;
  }
  return maps;
}

function readOptionName(map, value, group, label) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new CliError(`${label} 的 ${group} 必须是数字或字符串枚举 id，收到：${JSON.stringify(value)}`);
  }
  const name = map.get(String(value));
  if (name === undefined) {
    throw new CliError(`${label} 的 ${group}=${JSON.stringify(value)} 在 option.json 的 ${group} 枚举中不存在`);
  }
  return name;
}

function classifySkin(shipKey, skinKey) {
  if (skinKey === shipKey) return '默认';
  if (skinKey.endsWith('_g')) return '改造';
  if (skinKey.endsWith('_h')) return '誓约';
  return '换装';
}

/**
 * 严格校验源数据并生成规范条目。任何缺失、未知枚举、悬空父级、
 * 重复换装 key 或 new.json 引用不一致都会直接失败，不静默降级。
 */
function buildCatalog(raw) {
  const options = parseOptions(raw.option);
  const rawShip = expectObject(raw.ship, 'ship.json');
  const rawSkin = expectObject(raw.skin, 'skin.json');
  const rawNew = expectObject(raw.new, 'new.json');

  const shipKeys = Object.keys(rawShip);
  if (shipKeys.length === 0) throw new CliError('ship.json 没有任何舰船条目');
  if (Object.keys(rawSkin).length === 0) throw new CliError('skin.json 没有任何换装分组');

  // new.json：cg 不进入索引；ship 是舰船 key 列表；skin 是 换装 key -> 舰船 key 映射。
  if (!Array.isArray(rawNew.cg)) throw new CliError('new.json 的 cg 必须是数组');
  rawNew.cg.forEach((value, index) => {
    if (typeof value !== 'string') throw new CliError(`new.json 的 cg[${index}] 必须是字符串`);
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new CliError(`new.json 的 cg[${index}] 不是合法 URL：${JSON.stringify(value)}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CliError(`new.json 的 cg[${index}] 必须是 http(s) URL：${JSON.stringify(value)}`);
    }
  });
  if (!Array.isArray(rawNew.ship)) throw new CliError('new.json 的 ship 必须是数组');
  if (!isPlainObject(rawNew.skin)) throw new CliError('new.json 的 skin 必须是对象');

  const newShipKeys = new Set();
  for (const shipKey of rawNew.ship) {
    if (typeof shipKey !== 'string' || !Object.prototype.hasOwnProperty.call(rawShip, shipKey)) {
      throw new CliError(`new.json 的 ship 引用了不存在的舰船：${JSON.stringify(shipKey)}`);
    }
    newShipKeys.add(shipKey);
  }
  for (const [skinKey, shipKey] of Object.entries(rawNew.skin)) {
    if (typeof shipKey !== 'string' || !Object.prototype.hasOwnProperty.call(rawShip, shipKey)) {
      throw new CliError(
        `new.json 的 skin[${JSON.stringify(skinKey)}] 指向不存在的舰船：${JSON.stringify(shipKey)}`,
      );
    }
  }

  let trimmedNameCount = 0;
  const ships = [];
  for (const shipKey of shipKeys) {
    assertSafeKey(shipKey, 'ship.json 的舰船 key');
    const rawEntry = rawShip[shipKey];
    const label = `ship.json 舰船 ${JSON.stringify(shipKey)}`;
    const entry = expectObject(rawEntry, label);
    const rawName = requireField(entry, 'name', label);
    if (typeof rawName === 'string' && rawName !== rawName.trim()) trimmedNameCount += 1;
    const name = readName(rawName, `${label}.name`);
    const painting = readPainting(requireField(entry, 'painting', label), `${label}.painting`);
    const typeName = readOptionName(
      options.type,
      requireField(entry, 'type', label),
      'type',
      label,
    );
    const rarityName = readOptionName(
      options.rarity,
      requireField(entry, 'rarity', label),
      'rarity',
      label,
    );
    const nationalityName = readOptionName(
      options.nationality,
      requireField(entry, 'nationality', label),
      'nationality',
      label,
    );
    ships.push({
      id: shipKey,
      painting,
      name,
      typeName,
      rarityName,
      nationalityName,
      isNew: newShipKeys.has(shipKey),
    });
  }

  const skins = [];
  const sourceSkinIds = new Set();
  const seenSkinKeys = new Map(); // skinKey -> shipKey；用于校验 new.json 的全局映射
  const seenIds = new Set();
  const skinTypeCounts = Object.fromEntries(SKIN_TYPES.map((type) => [type, 0]));
  let nonPrefixedSkinCount = 0;

  for (const ship of ships) {
    if (!Object.prototype.hasOwnProperty.call(rawSkin, ship.id)) {
      throw new CliError(`skin.json 缺少舰船 ${JSON.stringify(ship.id)} 的换装分组（无法生成默认换装）`);
    }
    const group = rawSkin[ship.id];
    const groupLabel = `skin.json 分组 ${JSON.stringify(ship.id)}`;
    expectObject(group, groupLabel);
    const skinKeys = Object.keys(group);
    if (skinKeys.length === 0) throw new CliError(`${groupLabel} 为空`);
    if (!Object.prototype.hasOwnProperty.call(group, ship.id)) {
      throw new CliError(`${groupLabel} 缺少与舰船同名的默认换装 ${JSON.stringify(ship.id)}`);
    }
    for (const skinKey of skinKeys) {
      assertSafeKey(skinKey, 'skin.json 的换装 key');
      const rawEntry = group[skinKey];
      const label = `skin.json 换装 ${JSON.stringify(`${ship.id}:${skinKey}`)}`;
      const entry = expectObject(rawEntry, label);
      const rawName = requireField(entry, 'name', label);
      if (typeof rawName === 'string' && rawName !== rawName.trim()) trimmedNameCount += 1;
      const name = readName(rawName, `${label}.name`);
      const painting = readPainting(requireField(entry, 'painting', label), `${label}.painting`);

      const previousGroup = seenSkinKeys.get(skinKey);
      if (previousGroup !== undefined) {
        throw new CliError(
          `skin.json 的换装 key ${JSON.stringify(skinKey)} 在分组 ${JSON.stringify(previousGroup)} 与 ${JSON.stringify(ship.id)} 中重复；new.json 以换装 key 为映射键，无法唯一定位`,
        );
      }
      seenSkinKeys.set(skinKey, ship.id);

      const id = `${ship.id}@${skinKey}`;
      if (seenIds.has(id)) throw new CliError(`重复的换装 id：${JSON.stringify(id)}`);
      seenIds.add(id);
      sourceSkinIds.add(id);

      let isNew = false;
      if (Object.prototype.hasOwnProperty.call(rawNew.skin, skinKey)) {
        const declared = rawNew.skin[skinKey];
        if (declared !== ship.id) {
          throw new CliError(
            `new.json 的 skin[${JSON.stringify(skinKey)}] 指向舰船 ${JSON.stringify(declared)}，但该换装实际属于 ${JSON.stringify(ship.id)}`,
          );
        }
        isNew = true;
      }

      const type = classifySkin(ship.id, skinKey);
      skinTypeCounts[type] += 1;
      if (skinKey !== ship.id && !skinKey.startsWith(`${ship.id}_`)) nonPrefixedSkinCount += 1;
      skins.push({ id, shipId: ship.id, skinKey, painting, name, type, isNew });
    }
  }

  for (const groupKey of Object.keys(rawSkin)) {
    if (!Object.prototype.hasOwnProperty.call(rawShip, groupKey)) {
      throw new CliError(`skin.json 分组 ${JSON.stringify(groupKey)} 在 ship.json 中不存在（悬空父级）`);
    }
  }
  for (const skinKey of Object.keys(rawNew.skin)) {
    if (!seenSkinKeys.has(skinKey)) {
      throw new CliError(`new.json 的 skin[${JSON.stringify(skinKey)}] 引用了不存在的换装`);
    }
  }

  if (skins.length !== sourceSkinIds.size) {
    throw new CliError('内部错误：生成的换装条数与源数据换装 key 数不一致');
  }
  if (ships.length !== shipKeys.length) {
    throw new CliError('内部错误：生成的舰船条数与源数据舰船 key 数不一致');
  }

  return {
    ships,
    skins,
    sourceShipIds: new Set(shipKeys),
    sourceSkinIds,
    stats: {
      shipCount: ships.length,
      skinCount: skins.length,
      itemCount: ships.length + skins.length,
      skinTypeCounts,
      newShipCount: ships.filter((ship) => ship.isNew).length,
      newSkinCount: skins.filter((skin) => skin.isNew).length,
      nonPrefixedSkinCount,
      trimmedNameCount,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* -------------------------------------------------------------------------- */
/* 规范条目 -> Manifest v1                                                      */
/* -------------------------------------------------------------------------- */

function renderShipItem(ship) {
  const uri = iconUri(ship.painting);
  const attributes = {
    舰种: ship.typeName,
    稀有度: ship.rarityName,
    阵营: ship.nationalityName,
  };
  if (ship.isNew) attributes['新增'] = '是';
  return {
    schema_version: SCHEMA_VERSION,
    game_id: GAME_ID,
    category: 'ship',
    id: ship.id,
    links: [],
    name_i18n: { 'zh-CN': ship.name },
    asset: { type: 'image', uri, thumbnail_uri: uri },
    attributes,
  };
}

function renderSkinItem(skin, ship) {
  const uri = iconUri(skin.painting);
  const attributes = {
    舰船: ship.name,
    舰种: ship.typeName,
    稀有度: ship.rarityName,
    阵营: ship.nationalityName,
    换装类型: skin.type,
  };
  if (skin.isNew) attributes['新增'] = '是';

  // 默认换装的源名称通常与舰船名相同；相同时显示“默认”以避免“鞍山 · 鞍山”。
  // 个别默认换装源名称不同（如 死亡主宰 / DEAD MASTER），保留源名称。
  const displayName =
    skin.skinKey === ship.id && skin.name === ship.name
      ? `${ship.name} · 默认`
      : `${ship.name} · ${skin.name}`;

  return {
    schema_version: SCHEMA_VERSION,
    game_id: GAME_ID,
    category: 'skin',
    id: skin.id,
    links: [{ category: 'ship', id: ship.id }],
    name_i18n: { 'zh-CN': displayName },
    asset: { type: 'image', uri, thumbnail_uri: uri },
    attributes,
  };
}

function summarizeItem(item) {
  return {
    id: item.id,
    category: item.category,
    name_i18n: item.name_i18n,
    thumbnail_uri: item.asset.thumbnail_uri ?? item.asset.uri,
    attributes: item.attributes ?? {},
  };
}

function linkFromSummary(summary) {
  return {
    id: summary.id,
    category: summary.category,
    name_i18n: summary.name_i18n,
    thumbnail_uri: summary.thumbnail_uri,
  };
}

function metadataWithUpdatedAt(manifestBase, updatedAt) {
  return {
    schema_version: manifestBase.schema_version,
    game_id: manifestBase.game_id,
    game_name_i18n: manifestBase.game_name_i18n,
    locales: manifestBase.locales,
    base_uri: manifestBase.base_uri,
    updated_at: updatedAt,
    shards: manifestBase.shards,
  };
}

function withoutUpdatedAt(metadata) {
  if (!isPlainObject(metadata)) return metadata;
  const copy = { ...metadata };
  delete copy.updated_at;
  return copy;
}

function buildBundle(catalog) {
  const shipsById = new Map(catalog.ships.map((ship) => [ship.id, ship]));

  const shipItems = [...catalog.ships]
    .sort((a, b) => compareCodeUnits(a.id, b.id))
    .map(renderShipItem);

  // 换装按父舰船、换装类型（默认→换装→改造→誓约）、id 排序，便于同舰换装相邻展示。
  const skinItems = [...catalog.skins]
    .sort(
      (a, b) =>
        compareCodeUnits(a.shipId, b.shipId) ||
        SKIN_TYPE_ORDER[a.type] - SKIN_TYPE_ORDER[b.type] ||
        compareCodeUnits(a.id, b.id),
    )
    .map((skin) => renderSkinItem(skin, shipsById.get(skin.shipId)));

  const shipSummaries = shipItems.map(summarizeItem);
  const skinSummaries = skinItems.map(summarizeItem);
  const shipSummaryById = new Map(shipSummaries.map((summary) => [summary.id, summary]));
  const skinSummaryById = new Map(skinSummaries.map((summary) => [summary.id, summary]));
  const skinItemById = new Map(skinItems.map((item) => [item.id, item]));
  const skinsByShip = new Map();
  for (const skin of catalog.skins) {
    const summary = skinSummaryById.get(skin.id);
    if (!summary) continue;
    if (!skinsByShip.has(skin.shipId)) skinsByShip.set(skin.shipId, []);
    skinsByShip.get(skin.shipId).push(linkFromSummary(summary));
  }
  // 双向关联：links 中的每一项都与索引摘要一致，仅不包含 attributes。
  const shipSummaryByShip = new Map(shipItems.map((ship) => [ship.id, shipSummaryById.get(ship.id)]));
  for (const shipItem of shipItems) {
    shipItem.links = skinsByShip.get(shipItem.id) ?? [];
  }
  for (const skin of catalog.skins) {
    const skinItem = skinItemById.get(skin.id);
    const shipSummary = shipSummaryByShip.get(skin.shipId);
    if (skinItem && shipSummary) skinItem.links = [linkFromSummary(shipSummary)];
  }

  const shipShard = {
    schema_version: SCHEMA_VERSION,
    game_id: GAME_ID,
    category: SHIP_CATEGORY.key,
    category_name_i18n: { ...SHIP_CATEGORY.name_i18n },
    items: shipSummaries,
  };
  const skinShard = {
    schema_version: SCHEMA_VERSION,
    game_id: GAME_ID,
    category: SKIN_CATEGORY.key,
    category_name_i18n: { ...SKIN_CATEGORY.name_i18n },
    items: skinSummaries,
  };
  const manifestBase = {
    schema_version: SCHEMA_VERSION,
    game_id: GAME_ID,
    game_name_i18n: { ...GAME_NAME_I18N },
    locales: [...SUPPORTED_LOCALES],
    base_uri: ASSET_BASE_URI,
    shards: [
      {
        category: SHIP_CATEGORY.key,
        category_name_i18n: { ...SHIP_CATEGORY.name_i18n },
      },
      {
        category: SKIN_CATEGORY.key,
        category_name_i18n: { ...SKIN_CATEGORY.name_i18n },
      },
    ],
  };

  const itemDetails = new Map();
  for (const item of [...shipItems, ...skinItems]) {
    itemDetails.set(ITEM_REL(item.category, item.id), item);
  }
  const itemContents = new Map();
  for (const [rel, item] of itemDetails) itemContents.set(rel, serialize(item));

  const uniqueImageUrls = new Set([...shipItems, ...skinItems].map((item) => item.asset.uri));
  return {
    manifestBase,
    shipShard,
    skinShard,
    shipItems,
    skinItems,
    itemDetails,
    itemContents,
    sourceShipIds: catalog.sourceShipIds,
    sourceSkinIds: catalog.sourceSkinIds,
    stats: { ...catalog.stats, uniqueImageUrlCount: uniqueImageUrls.size },
  };
}

function expectedRels(bundle) {
  return [
    ...bundle.itemDetails.keys(),
    SHARD_REL('ship'),
    SHARD_REL('skin'),
    METADATA_REL,
  ];
}

function materializeFiles(bundle, updatedAt) {
  const files = [];
  for (const [rel, content] of bundle.itemContents) files.push({ rel, content });
  files.push({ rel: SHARD_REL('ship'), content: serialize(bundle.shipShard) });
  files.push({ rel: SHARD_REL('skin'), content: serialize(bundle.skinShard) });
  files.push({
    rel: METADATA_REL,
    content: serialize(metadataWithUpdatedAt(bundle.manifestBase, updatedAt)),
  });
  return files;
}

/* -------------------------------------------------------------------------- */
/* 时间戳                                                                       */
/* -------------------------------------------------------------------------- */

function getUpdatedAt(metadata) {
  if (!isPlainObject(metadata)) return null;
  const ts = metadata.updated_at;
  if (typeof ts !== 'string') return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  let canonical;
  try {
    canonical = new Date(ms).toISOString();
  } catch {
    return null;
  }
  return canonical === ts ? { ts, ms } : null;
}

/** 严格递增：即使内容在同一毫秒内变化，也会得到比旧值新的 updated_at。 */
function nextTimestamp(previousTs) {
  const now = Date.now();
  let ms = now;
  if (previousTs) {
    const previous = Date.parse(previousTs);
    if (Number.isFinite(previous)) ms = Math.max(ms, previous + 1);
  }
  return new Date(ms).toISOString();
}

/* -------------------------------------------------------------------------- */
/* 文件读写                                                                     */
/* -------------------------------------------------------------------------- */

async function readTextIfExists(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new CliError(`读取 ${file} 失败：${error.message}`);
  }
}

async function readOutputTexts(outDir, rels) {
  const texts = {};
  for (const rel of rels) {
    texts[rel] = await readTextIfExists(path.join(outDir, ...rel.split('/')));
  }
  return texts;
}

function tryParseJson(text, label) {
  if (text === null) return { ok: false, error: `${label} 不存在` };
  try {
    return { ok: true, value: JSON.parse(stripBom(text)) };
  } catch (error) {
    return { ok: false, error: `${label} 不是合法 JSON：${error.message}` };
  }
}

function parseRequiredJson(text, label) {
  const parsed = tryParseJson(text, label);
  if (!parsed.ok) throw new CliError(parsed.error);
  return parsed.value;
}

async function writeFiles(outDir, files) {
  for (const file of files) {
    const target = path.join(outDir, ...file.rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
  }
}

async function findStaleItemFiles(outDir, bundle) {
  const expected = new Set(bundle.itemDetails.keys());
  const stale = [];
  for (const category of ITEM_CATEGORIES) {
    const dir = path.join(outDir, SHARD_DIR, category);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new CliError(`读取目录 ${dir} 失败：${error.message}`);
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      if (entry.name === '_index.json') continue;
      const rel = `${SHARD_DIR}/${category}/${entry.name}`;
      if (!expected.has(rel)) stale.push(rel);
    }
  }
  return stale.sort();
}

function parseBundleTexts(texts, bundle) {
  const metadata = parseRequiredJson(texts[METADATA_REL], METADATA_REL);
  const shards = {};
  const items = {};
  for (const category of ITEM_CATEGORIES) {
    shards[category] = parseRequiredJson(texts[SHARD_REL(category)], SHARD_REL(category));
    const map = new Map();
    for (const [rel, detail] of bundle.itemDetails) {
      if (detail.category !== category) continue;
      map.set(detail.id, parseRequiredJson(texts[rel], rel));
    }
    items[category] = map;
  }
  return { metadata, shards, items };
}

/* -------------------------------------------------------------------------- */
/* 实际产物结构校验（独立于生成逻辑，直接检查磁盘上读回的对象）                     */
/* -------------------------------------------------------------------------- */

function validateBundleShape(parsed) {
  const errors = [];
  const add = (message) => {
    if (errors.length < 60) errors.push(message);
  };
  const { metadata, shards, items } = parsed;
  if (!isPlainObject(metadata)) {
    add(`${METADATA_REL} 顶层必须是 JSON 对象`);
    return errors;
  }
  if (metadata.schema_version !== SCHEMA_VERSION) add(`${METADATA_REL}：schema_version 必须为 ${SCHEMA_VERSION}`);
  if (!isGameId(metadata.game_id)) add(`${METADATA_REL}：game_id 必须匹配 ^[a-z0-9][a-z0-9-]*$`);
  if (!isI18nText(metadata.game_name_i18n)) add(`${METADATA_REL}：game_name_i18n 必须是至少含一种非空语言的字符串映射`);
  if (!isNonEmptyString(metadata.base_uri)) add(`${METADATA_REL}：base_uri 必须是非空字符串`);
  if (!Array.isArray(metadata.locales) || metadata.locales.length === 0 || metadata.locales.some((locale) => !isNonEmptyString(locale))) {
    add(`${METADATA_REL}：locales 必须是非空语言代码数组`);
  } else if (new Set(metadata.locales).size !== metadata.locales.length) {
    add(`${METADATA_REL}：locales 不得重复`);
  }
  if (!getUpdatedAt(metadata)) add(`${METADATA_REL}：updated_at 必须是形如 2026-01-01T00:00:00.000Z 的 UTC ISO 8601 时间`);
  if (!Array.isArray(metadata.shards)) {
    add(`${METADATA_REL}：shards 必须是数组`);
    return errors;
  }

  const refs = new Map();
  metadata.shards.forEach((ref, index) => {
    const label = `${METADATA_REL} 的 shards[${index}]`;
    if (!isPlainObject(ref)) {
      add(`${label} 必须是对象`);
      return;
    }
    if (!isNonEmptyString(ref.category)) {
      add(`${label}.category 必须是非空字符串`);
      return;
    }
    if (refs.has(ref.category)) add(`${label}：分类 ${ref.category} 重复`);
    refs.set(ref.category, ref);
    if (!isI18nText(ref.category_name_i18n)) add(`${label}.category_name_i18n 必须是至少含一种非空语言的字符串映射`);
  });
  for (const category of ITEM_CATEGORIES) {
    if (!refs.has(category)) add(`${METADATA_REL}：缺少分类 ${category} 的引用`);
    else if (refs.get(category).uri !== undefined) add(`${METADATA_REL}：分类 ${category} 不应再写 uri 字段`);
  }
  for (const category of refs.keys()) {
    if (!ITEM_CATEGORIES.includes(category)) add(`${METADATA_REL}：存在本适配器不支持分类 ${category}`);
  }

  const idsByCategory = new Map();
  const linkRefs = [];

  for (const category of ITEM_CATEGORIES) {
    const shard = shards[category];
    const label = `${SHARD_REL(category)}`;
    if (!isPlainObject(shard)) {
      add(`分类 ${category} 的分片缺失或不是 JSON 对象`);
      continue;
    }
    if (shard.schema_version !== SCHEMA_VERSION) add(`${label}：schema_version 必须为 ${SCHEMA_VERSION}`);
    if (shard.game_id !== metadata.game_id) add(`${label}：game_id 与根元数据不一致`);
    if (shard.category !== category) add(`${label}：category 应为 ${JSON.stringify(category)}`);
    if (!isI18nText(shard.category_name_i18n)) add(`${label}：category_name_i18n 必须是至少含一种非空语言的字符串映射`);
    const ref = refs.get(category);
    if (ref && !jsonEqual(ref.category_name_i18n, shard.category_name_i18n)) {
      add(`分类 ${category}：根元数据与分片的 category_name_i18n 不一致`);
    }
    if (!Array.isArray(shard.items)) {
      add(`${label}：items 必须是数组`);
      continue;
    }
    const summaries = new Map();
    idsByCategory.set(category, summaries);
    shard.items.forEach((item, index) => {
      const where = `${label} items[${index}]`;
      if (!isPlainObject(item)) {
        add(`${where} 必须是对象`);
        return;
      }
      if (!isNonEmptyString(item.id)) add(`${where}.id 必须是非空字符串`);
      else {
        if (!ITEM_ID_RE.test(item.id)) add(`${where}.id 含不支持的字符：${JSON.stringify(item.id)}`);
        if (summaries.has(item.id)) add(`${label}：id 重复：${JSON.stringify(item.id)}`);
        summaries.set(item.id, item);
      }
      if (item.category !== category) add(`${where}.category 必须等于 ${JSON.stringify(category)}`);
      if (!isI18nText(item.name_i18n)) add(`${where}.name_i18n 必须是至少含一种非空语言的字符串映射`);
      if (!isNonEmptyString(item.thumbnail_uri) || !paintingFromIconUri(item.thumbnail_uri)) {
        add(`${where}.thumbnail_uri 不是受支持的相对图标 URI`);
      }
      if (!isPlainObject(item.attributes)) add(`${where}.attributes 必须是对象`);
      else {
        for (const [key, value] of Object.entries(item.attributes)) {
          if (!isNonEmptyString(key) || !isNonEmptyString(value)) add(`${where}.attributes[${JSON.stringify(key)}] 必须是非空字符串`);
        }
      }
    });

    const details = items[category];
    if (!(details instanceof Map)) {
      add(`${label}：缺少逐条详情`);
      continue;
    }
    for (const id of summaries.keys()) {
      if (!details.has(id)) add(`${label}：缺少条目 ${JSON.stringify(id)} 的详情文件`);
    }
    for (const [id, item] of details) {
      const where = `${ITEM_REL(category, id)}`;
      if (!summaries.has(id)) add(`${where}：分片中没有对应条目`);
      if (!isPlainObject(item)) {
        add(`${where} 必须是 JSON 对象`);
        continue;
      }
      if (item.schema_version !== SCHEMA_VERSION) add(`${where}：schema_version 必须为 ${SCHEMA_VERSION}`);
      if (item.game_id !== metadata.game_id) add(`${where}：game_id 与根元数据不一致`);
      if (item.category !== category) add(`${where}：category 应为 ${JSON.stringify(category)}`);
      if (item.id !== id) add(`${where}：id 应为 ${JSON.stringify(id)}`);
      if (!isI18nText(item.name_i18n)) add(`${where}：name_i18n 必须是至少含一种非空语言的字符串映射`);
      if (!Array.isArray(item.links)) {
        add(`${where}：links 必须是数组`);
      } else {
        item.links.forEach((link, linkIndex) => {
          if (
            !isPlainObject(link) ||
            !isNonEmptyString(link.category) ||
            !isNonEmptyString(link.id) ||
            !isI18nText(link.name_i18n) ||
            !isNonEmptyString(link.thumbnail_uri) ||
            !paintingFromIconUri(link.thumbnail_uri)
          ) {
            add(`${where}：links[${linkIndex}] 必须与索引摘要一致（id/category/name_i18n/thumbnail_uri）`);
          } else {
            linkRefs.push({ where: `${where} links[${linkIndex}]`, link });
          }
        });
      }
      if (!isPlainObject(item.asset)) add(`${where}：asset 必须是对象`);
      else {
        if (item.asset.type !== 'image') add(`${where}：asset.type 必须为 "image"`);
        if (!paintingFromIconUri(item.asset.uri)) add(`${where}：asset.uri 不是受支持的相对图标 URI`);
        if (item.asset.thumbnail_uri !== undefined && !paintingFromIconUri(item.asset.thumbnail_uri)) add(`${where}：asset.thumbnail_uri 不是受支持的相对图标 URI`);
        for (const dimension of ['width', 'height']) {
          if (item.asset[dimension] !== undefined && (!Number.isInteger(item.asset[dimension]) || item.asset[dimension] <= 0)) {
            add(`${where}：asset.${dimension} 必须是正整数`);
          }
        }
      }
      if (item.attributes !== undefined) {
        if (!isPlainObject(item.attributes)) add(`${where}：attributes 必须是对象`);
        else {
          for (const [key, value] of Object.entries(item.attributes)) {
            if (!isNonEmptyString(key) || !isNonEmptyString(value)) add(`${where}：attributes[${JSON.stringify(key)}] 必须是非空字符串`);
          }
        }
      }
      if (item.source_url !== undefined && (typeof item.source_url !== 'string' || !/^https?:\/\//i.test(item.source_url))) {
        add(`${where}：source_url 必须是 http(s) URL`);
      }
    }
  }

  for (const link of linkRefs) {
    const summaries = idsByCategory.get(link.link.category);
    if (!summaries) {
      add(`${link.where} 引用了未知分类 ${JSON.stringify(link.link.category)}`);
      continue;
    }
    const target = summaries.get(link.link.id);
    if (!target) {
      add(`${link.where} 的 id=${JSON.stringify(link.link.id)} 在 ${link.link.category} 分类中不存在`);
      continue;
    }
    const expectedLink = {
      id: target.id,
      category: target.category,
      name_i18n: target.name_i18n,
      thumbnail_uri: target.thumbnail_uri,
    };
    if (!jsonEqual(link.link, expectedLink)) {
      add(`${link.where} 必须与 ${link.link.category}/${link.link.id} 的索引摘要（不含 attributes）完全一致`);
    }
  }

  return errors;
}

function summarizeActual(parsed) {
  const shipItems = parsed.shards.ship.items;
  const skinItems = parsed.shards.skin.items;
  const urls = new Set();
  for (const category of ITEM_CATEGORIES) {
    for (const item of parsed.items[category].values()) urls.add(item.asset.uri);
  }
  const ids = new Set([...shipItems, ...skinItems].map((item) => item.id));
  return {
    shipCount: shipItems.length,
    skinCount: skinItems.length,
    itemCount: shipItems.length + skinItems.length,
    uniqueIdCount: ids.size,
    uniqueImageUrlCount: urls.size,
  };
}

function compareActualToExpected(actual, expected) {
  const problems = [];
  if (!jsonEqual(withoutUpdatedAt(actual.metadata), expected.manifestBase)) {
    problems.push(`${METADATA_REL}：除 updated_at 外的内容与当前源数据的生成结果不一致`);
  }
  for (const category of ITEM_CATEGORIES) {
    const expectedShard = category === 'ship' ? expected.shipShard : expected.skinShard;
    const actualShard = actual.shards[category];
    if (!jsonEqual(actualShard, expectedShard)) {
      problems.push(`${SHARD_REL(category)}：分片内容与当前源数据的生成结果不一致`);
    }
    const expectedItems = new Map();
    for (const [rel, detail] of expected.itemDetails) {
      if (detail.category === category) expectedItems.set(detail.id, detail);
    }
    const actualItems = actual.items[category];
    const missing = [...expectedItems.keys()].filter((id) => !actualItems.has(id));
    const extra = [...actualItems.keys()].filter((id) => !expectedItems.has(id));
    if (missing.length > 0 || extra.length > 0) {
      problems.push(
        `${category}：条目详情与源数据 key 不一致（产物 ${actualItems.size} 条，源数据 ${expectedItems.size} 个 key` +
          `${missing.length > 0 ? `；缺少 ${sampleIds(missing)}` : ''}` +
          `${extra.length > 0 ? `；多出 ${sampleIds(extra)}` : ''}）`,
      );
    }
    const differentIds = [];
    for (const [id, item] of actualItems) {
      const expectedItem = expectedItems.get(id);
      if (!expectedItem || !jsonEqual(item, expectedItem)) differentIds.push(id);
    }
    if (differentIds.length > 0) {
      problems.push(`${category}：${differentIds.length} 条详情内容与当前源数据的生成结果不一致（如 ${sampleIds(differentIds)}）`);
    }
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/* 图片抽样 HEAD 检查（默认 8 个，绝不遍历全部 URL）                             */
/* -------------------------------------------------------------------------- */

function evenlySpaced(list, count) {
  if (count <= 0 || list.length === 0) return [];
  if (count >= list.length) return list.slice();
  if (count === 1) return [list[Math.floor((list.length - 1) / 2)]];
  const picked = [];
  for (let index = 0; index < count; index += 1) {
    picked.push(list[Math.round((index * (list.length - 1)) / (count - 1))]);
  }
  return [...new Set(picked)];
}

function pickImageSample(parsed, limit) {
  if (limit <= 0) return [];
  const urlsOf = (items) => [...new Set([...items.values()].map((item) => resolveAssetUrl(item.asset.uri)))];
  const shipUrls = urlsOf(parsed.items.ship);
  const skinUrls = urlsOf(parsed.items.skin);
  const chosen = [];
  const take = (urls, count) => {
    if (count <= 0) return;
    const available = urls.filter((url) => !chosen.includes(url));
    for (const url of evenlySpaced(available, Math.min(count, available.length))) {
      if (!chosen.includes(url)) chosen.push(url);
    }
  };
  take(shipUrls, Math.ceil(limit / 2));
  take(skinUrls, limit - chosen.length);
  take(shipUrls, limit - chosen.length);
  take(skinUrls, limit - chosen.length);
  return chosen.slice(0, limit);
}

async function headWithRetry(url) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`HTTP ${response.status}`);
        if (attempt === 1) {
          await delay(600);
          continue;
        }
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === 1) await delay(600);
    }
  }
  throw lastError ?? new Error('未知网络错误');
}

async function runImageHeadCheck(parsed, limit) {
  const urls = pickImageSample(parsed, limit);
  if (urls.length === 0) {
    log('图片抽检：没有可抽样的图标 URL，跳过');
    return;
  }
  log(`图片抽检：对 ${urls.length} 个图标 URL 发送 HEAD（确定性抽样，不做全量校验）`);
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        const response = await headWithRetry(url);
        return {
          url,
          status: response.status,
          contentType: response.headers.get('content-type') ?? '',
          contentLength: response.headers.get('content-length') ?? '',
        };
      } catch (error) {
        return { url, error: error.message };
      }
    }),
  );

  let failures = 0;
  for (const result of results) {
    if (result.error) {
      failures += 1;
      process.stderr.write(`  [失败] ${result.url}：${result.error}\n`);
      continue;
    }
    const typeOk = result.contentType === '' || /^image\/png\b/i.test(result.contentType);
    const lengthOk = result.contentLength === '' || Number(result.contentLength) > 0;
    const ok = result.status === 200 && typeOk && lengthOk;
    if (!ok) failures += 1;
    process.stdout.write(
      `  [${ok ? '通过' : '失败'}] HTTP ${result.status} ${result.contentType || '无 content-type'} ${result.contentLength || '?'}B ${result.url}\n`,
    );
  }
  if (failures > 0) {
    throw new CliError(`图片抽检失败：${failures}/${results.length} 个图标 URL 未返回 200 image/png（见上方列表）`);
  }
  log(`图片抽检通过：${results.length}/${results.length} 个 URL 返回 HTTP 200 且为 image/png（仅抽样）`);
}

/* -------------------------------------------------------------------------- */
/* 生成模式                                                                     */
/* -------------------------------------------------------------------------- */

function logSourceSummary(catalog) {
  const types = catalog.stats.skinTypeCounts;
  log(
    `源数据：舰船 ${catalog.stats.shipCount} 条、换装 ${catalog.stats.skinCount} 条；` +
      `换装类型 默认 ${types['默认']} / 换装 ${types['换装']} / 改造 ${types['改造']} / 誓约 ${types['誓约']}；` +
      `新增标记 舰船 ${catalog.stats.newShipCount} / 换装 ${catalog.stats.newSkinCount}`,
  );
}

async function runGenerate(opts, expected) {
  const outDir = opts.outDir;
  const rels = expectedRels(expected);
  const existing = await readOutputTexts(outDir, rels);

  const oldMetadataParsed = tryParseJson(existing[METADATA_REL], METADATA_REL);
  const oldMetadata = oldMetadataParsed.ok ? oldMetadataParsed.value : null;
  const oldTimestamp = getUpdatedAt(oldMetadata);
  const oldTs = oldTimestamp ? oldTimestamp.ts : null;

  // 语义变化检测：忽略格式与 updated_at，只看生成内容是否变化。
  let contentChanged = false;
  if (!oldMetadataParsed.ok || !jsonEqual(withoutUpdatedAt(oldMetadata), expected.manifestBase)) {
    contentChanged = true;
  }
  for (const [rel, expectedShard] of [
    [SHARD_REL('ship'), expected.shipShard],
    [SHARD_REL('skin'), expected.skinShard],
  ]) {
    const parsed = tryParseJson(existing[rel], rel);
    if (!parsed.ok || !jsonEqual(parsed.value, expectedShard)) contentChanged = true;
  }
  for (const [rel, expectedItem] of expected.itemDetails) {
    const parsed = tryParseJson(existing[rel], rel);
    if (!parsed.ok || !jsonEqual(parsed.value, expectedItem)) contentChanged = true;
  }
  const staleFiles = await findStaleItemFiles(outDir, expected);
  if (staleFiles.length > 0) contentChanged = true;

  // 内容未变时保留现有 updated_at；仅当内容变化（或旧时间戳缺失/非法）时更新时间。
  const timestampChanged = contentChanged || oldTs === null;
  const updatedAt = timestampChanged ? nextTimestamp(oldTs) : oldTs;
  const outputs = materializeFiles(expected, updatedAt);

  const pending = outputs.filter((file) => existing[file.rel] !== file.content);
  if (pending.length > 0) {
    await writeFiles(outDir, pending);
    log(`写入 ${pending.length} 个文件（其中 ${pending.length - Math.min(pending.length, 3)} 个为逐条详情）`);
  } else {
    log('文件内容与生成结果一致，未写入任何文件。');
  }
  for (const rel of staleFiles) {
    await unlink(path.join(outDir, ...rel.split('/')));
  }
  if (staleFiles.length > 0) log(`删除 ${staleFiles.length} 个已不存在的旧条目文件`);
  log(
    contentChanged
      ? `生成内容有变化，updated_at 更新为 ${updatedAt}`
      : `生成内容未变，保留 updated_at=${updatedAt}${timestampChanged ? '（原值缺失或非法，已重新生成）' : ''}`,
  );

  // 从磁盘读回实际产物，独立校验结构与源数据覆盖。
  const actualTexts = await readOutputTexts(outDir, rels);
  for (const file of outputs) {
    if (actualTexts[file.rel] !== file.content) {
      throw new CliError(`${file.rel} 写入后内容与预期不一致（可能被其它进程修改）`);
    }
  }
  const actual = parseBundleTexts(actualTexts, expected);
  const shapeErrors = validateBundleShape(actual);
  if (shapeErrors.length > 0) {
    throw new CliError(`生成结果未通过结构自检（脚本缺陷）：\n  - ${shapeErrors.join('\n  - ')}`);
  }
  const compareProblems = compareActualToExpected(actual, expected);
  if (compareProblems.length > 0) {
    throw new CliError(`生成结果与源数据不一致（脚本缺陷）：\n  - ${compareProblems.join('\n  - ')}`);
  }

  const summary = summarizeActual(actual);
  log(
    `实际产物自检通过：ship ${summary.shipCount} 条、skin ${summary.skinCount} 条，共 ${summary.itemCount} 条 / ` +
      `${summary.uniqueIdCount} 个唯一 id / ${summary.uniqueImageUrlCount} 个唯一图标 URL；` +
      'id 唯一、索引摘要含 attributes、图片 URI 相对 base_uri、links 与摘要一致且引用有效、全部条目与源数据 key 一一对应',
  );
  if (opts.headSample > 0) await runImageHeadCheck(actual, opts.headSample);
  else log('图片抽检：已跳过（--offline / --no-image-check / --head-sample 0）');

  log(`完成：${displayPath(path.join(outDir, METADATA_REL))}（${expected.stats.itemCount} 条，更新于 ${updatedAt}）`);
}

/* -------------------------------------------------------------------------- */
/* 检查模式                                                                     */
/* -------------------------------------------------------------------------- */

async function runCheck(opts, expected) {
  const outDir = opts.outDir;
  const rels = expectedRels(expected);
  const texts = await readOutputTexts(outDir, rels);
  const missing = rels.filter((rel) => texts[rel] === null);
  if (missing.length > 0) {
    throw new CliError(
      `产物不完整，缺少 ${missing.slice(0, 10).join('、')}${missing.length > 10 ? ` 等 ${missing.length} 个文件` : ''}；请运行：node _anime_archive.build.mjs`,
    );
  }
  const actual = parseBundleTexts(texts, expected);
  const shapeErrors = validateBundleShape(actual);
  if (shapeErrors.length > 0) {
    throw new CliError(
      `现有产物未通过结构校验：\n  - ${shapeErrors.join('\n  - ')}\n请重新生成：node _anime_archive.build.mjs`,
    );
  }

  const summary = summarizeActual(actual);
  log(
    `现有产物结构自检通过：ship ${summary.shipCount} 条、skin ${summary.skinCount} 条，共 ${summary.itemCount} 条；` +
      'id 唯一、索引摘要含 attributes、图片 URI 相对 base_uri、links 与摘要一致且引用有效',
  );

  const problems = compareActualToExpected(actual, expected);
  const staleReasons = [...problems];
  if (problems.length === 0) {
    // 语义一致时，进一步要求文件与规范序列化逐字节一致（等价于“再跑一次生成不会写文件”）。
    const timestamp = getUpdatedAt(actual.metadata);
    if (!timestamp) {
      staleReasons.push(`${METADATA_REL}：updated_at 非规范 ISO 时间`);
    } else {
      const outputs = materializeFiles(expected, timestamp.ts);
      for (const file of outputs) {
        if (texts[file.rel] !== file.content) {
          staleReasons.push(`${file.rel}：文件字节与规范生成结果不一致（可能是格式差异）`);
        }
      }
    }
    const staleFiles = await findStaleItemFiles(outDir, expected);
    for (const rel of staleFiles) staleReasons.push(`${rel}：已不在当前条目集合中的旧详情文件`);
  }

  if (staleReasons.length > 0) {
    throw new CliError(
      `清单不是最新，需要重新生成：\n  - ${staleReasons.slice(0, 30).join('\n  - ')}${staleReasons.length > 30 ? `\n  - ……共 ${staleReasons.length} 项` : ''}\n运行：node _anime_archive.build.mjs`,
    );
  }

  log('清单已是最新：条目与源数据 key 一一对应，文件与规范生成结果逐字节一致，无需更新。');
  if (opts.headSample > 0) await runImageHeadCheck(actual, opts.headSample);
  else log('图片抽检：已跳过（--offline / --no-image-check / --head-sample 0）');
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                         */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${helpText()}\n`);
    return;
  }

  log(`模式：${opts.check ? '检查（不写入）' : '生成'}；输出目录 ${displayPath(opts.outDir)}`);
  const source = await loadSourceData(opts);
  log(`数据源：${source.label}（option / ship / skin / new）`);

  const catalog = buildCatalog(source.raw);
  logSourceSummary(catalog);
  const expected = buildBundle(catalog);
  log(
    `生成结果：ship ${expected.stats.shipCount} 条；skin ${expected.stats.skinCount} 条（唯一图标 URL ${expected.stats.uniqueImageUrlCount} 个，` +
      `非父级前缀换装 key ${expected.stats.nonPrefixedSkinCount} 条，名称首尾空白 trim ${expected.stats.trimmedNameCount} 处）`,
  );

  if (opts.check) {
    await runCheck(opts, expected);
  } else {
    await runGenerate(opts, expected);
  }
}

main().catch((error) => {
  if (error instanceof CliError) {
    process.stderr.write(`错误：${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    process.stderr.write(`错误：未预期的失败：${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  }
});
