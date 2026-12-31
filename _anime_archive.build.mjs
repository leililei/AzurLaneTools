#!/usr/bin/env node
/**
 * 碧蓝航线（Azur Lane）清单适配器
 *
 * 从 AzurLaneTools 的公开数据 CDN 读取：
 *   {CDN}/data/{option,ship,skin,new}.json
 * 并探测同一 CDN 上的 Spine 资源：
 *   {CDN}/spine/{skinKey}/{skinKey}.skel | .json + .atlas + 图集页
 * 生成 Anime Archive Manifest v1（默认输出到仓库根目录，供 pages 分支发布）。
 * 输出字段严格遵循 anime-archive 的 docs/MANIFEST_SPEC.md：
 *   metadata 仅含 game_name_i18n / locales / base_uri / shards
 *   shard 仅含 category / category_name_i18n / items
 *   item 仅含 id / links / name_i18n / asset / attributes（source_url 可选）
 * 产物布局：
 *   _anime_archive.manifest.json
 *   _anime_archive/ship/_index.json
 *   _anime_archive/skin/_index.json
 *   _anime_archive/ship/{id}.json
 *   _anime_archive/skin/{id}.json
 *
 * 条目详情包含 id / links / name_i18n / asset / attributes；asset 是资源对象数组，
 * 首项为图片（列表缩略图），有 Spine 的换装再追加一个 spine 描述符。
 * 图标使用已确认可用的 {CDN}/shipicon/{painting}.png；spine 描述符记录
 * 相对 base_uri 的骨架/图集/贴图 URI，资源由 CDN 直接提供。
 * 仅依赖 Node 18+ 内置模块与全局 fetch。
 */
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = SCRIPT_DIR;

const CDN_ORIGIN = 'https://pub-85b4b8af407244bc8f1502127fc530c3.r2.dev';
const DATA_DIR_URL = `${CDN_ORIGIN}/data`;
const ASSET_BASE_URI = `${CDN_ORIGIN}/`;
const SOURCE_FILES = ['option', 'ship', 'skin', 'new'];
const METADATA_REL = '_anime_archive.manifest.json';
const SHARD_DIR = '_anime_archive';
const SHARD_REL = (category) => `${SHARD_DIR}/${category}/_index.json`;
const ITEM_REL = (category, id) => `${SHARD_DIR}/${category}/${id}.json`;
const ITEM_ID_RE = /^[A-Za-z0-9_.@~-]+$/;
const ITEM_CATEGORIES = ['ship', 'skin'];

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
const SPINE_FORMATS = ['skel', 'json'];
const SPINE_VERSION_RE = /^\d+\.\d+\.\d+(?:[.\w-]*)$/;
const SPINE_PAGE_RE = /^[A-Za-z0-9_.@~-]+(?:\/[A-Za-z0-9_.@~-]+)*$/;
const SPINE_PROBE_CONCURRENCY = 16;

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
    '用法：node _anime_archive.build.mjs [--help]',
    '',
    '无参数即生成全部内容：从公开 CDN 读取 option/ship/skin/new 数据，探测同一 CDN',
    '上的 spine 资源（spine/{skinKey}/{skinKey}.skel|.json + .atlas），在仓库根目录生成',
    '  _anime_archive.manifest.json',
    '  _anime_archive/{ship,skin}/_index.json',
    '  _anime_archive/{ship,skin}/{id}.json',
    '有 spine 资源的换装会在换装详情的 asset 数组里追加一个 type="spine" 描述符。',
    '写完后从磁盘读回全部产物，按 Manifest v1 校验结构、索引摘要、links 与源数据一致性。',
    '',
    '  -h, --help          显示本帮助',
    '',
    '退出码：0 成功；1 源数据、网络或校验失败；2 命令行用法错误。',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { help: false };
  for (const raw of argv) {
    if (raw === '-h' || raw === '--help') opts.help = true;
    else {
      throw new CliError(
        `未知参数：${raw}。无参数即生成全部内容，使用 --help 查看说明。`,
        2,
      );
    }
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

/** 从受支持的图标 URI 中提取 painting。 */
function paintingFromIconUri(value) {
  if (typeof value !== 'string') return null;
  const match = ICON_PATH_RE.exec(value);
  if (!match) return null;
  const painting = match[1];
  if (painting === '.' || painting === '..') return null;
  return painting;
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

async function loadSourceData() {
  const raw = {};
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
 * type 存在一项多 id（风帆：22/23/24），按 id 列表处理。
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
 * 严格校验源数据并生成规范条目：校验字段、枚举、父级、
 * 换装 key 唯一性与 new.json 引用一致性。
 */
function buildCatalog(raw) {
  const options = parseOptions(raw.option);
  const rawShip = expectObject(raw.ship, 'ship.json');
  const rawSkin = expectObject(raw.skin, 'skin.json');
  const rawNew = expectObject(raw.new, 'new.json');

  const shipKeys = Object.keys(rawShip);
  if (shipKeys.length === 0) throw new CliError('ship.json 没有任何舰船条目');
  if (Object.keys(rawSkin).length === 0) throw new CliError('skin.json 没有任何换装分组');

  // new.json：cg 字段做格式校验；ship 是舰船 key 列表；skin 是 换装 key -> 舰船 key 映射。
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
/* Spine 资源探测 / 读取                                                        */
/* -------------------------------------------------------------------------- */

/*
 * 上游 spine 资源约定（与 AzurLaneTools 立绘页一致）：
 *   {CDN}/spine/{skinKey}/{skinKey}.skel   骨架（JSON 格式为 .json）
 *   {CDN}/spine/{skinKey}/{skinKey}.atlas  图集描述
 *   {CDN}/spine/{skinKey}/{page}           图集页（atlas 内声明的 .png/.jpg/.webp）
 * 骨架与图集同时返回 HTTP 200/206 时视为可用并生成描述符。
 */

function readVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let position = offset;
  while (position < buffer.length) {
    const byte = buffer[position];
    position += 1;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: position };
    shift += 7;
    if (shift > 35) return null;
  }
  return null;
}

function readSpineString(buffer, offset) {
  const header = readVarint(buffer, offset);
  if (!header) return null;
  const byteCount = header.value;
  if (byteCount === 0) return { value: null, next: header.next };
  const size = byteCount - 1;
  if (header.next + size > buffer.length) return null;
  const raw = buffer.subarray(header.next, header.next + size);
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end -= 1;
  return { value: raw.subarray(0, end).toString('utf8'), next: header.next + size };
}

/** 从 skeleton 文件头识别 spine 版本：4.x = 8 字节 hash + version；3.x = hash + version。 */
function detectSpineVersion(buffer) {
  if (buffer.length >= 9) {
    const v4 = readSpineString(buffer, 8);
    if (v4 && typeof v4.value === 'string') {
      const match = /^(\d+\.\d+\.\d+[^\s]*)$/.exec(v4.value.trim());
      if (match) return match[1];
    }
  }
  const hash = readSpineString(buffer, 0);
  if (hash && hash.value !== null) {
    const v3 = readSpineString(buffer, hash.next);
    if (v3 && typeof v3.value === 'string') {
      const match = /^(\d+\.\d+\.\d+[^\s]*)$/.exec(v3.value.trim());
      if (match) return match[1];
    }
  }
  return null;
}

/** 解析 atlas 的页名：页名行后面紧跟 `size:` 或 `format:` 的页头。 */
function parseAtlasPages(text, label) {
  const lines = text.split(/\r?\n/);
  const pages = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === '') continue;
    let next = i + 1;
    while (next < lines.length && lines[next].trim() === '') next += 1;
    if (next < lines.length && /^(size|format)\s*:/.test(lines[next].trim())) pages.push(line);
  }
  if (pages.length === 0) throw new CliError(`${label} 中未找到任何图集页（.png/.jpg/.webp）`);
  const seen = new Set();
  for (const page of pages) {
    if (
      !SPINE_PAGE_RE.test(page) ||
      page.split('/').includes('..') ||
      !/\.(png|jpe?g|webp)$/i.test(page)
    ) {
      throw new CliError(`${label} 的图集页名不受支持：${JSON.stringify(page)}`);
    }
    if (seen.has(page)) throw new CliError(`${label} 的图集页重复：${JSON.stringify(page)}`);
    seen.add(page);
  }
  return pages;
}

function normalizeSpineRecords(rawRecords, catalog, label) {
  if (!Array.isArray(rawRecords)) throw new CliError(`${label} 必须是数组`);
  const skinsById = new Map(catalog.skins.map((skin) => [skin.id, skin]));
  const records = [];
  const seen = new Set();
  rawRecords.forEach((raw, index) => {
    const where = `${label}[${index}]`;
    const record = expectObject(raw, where);
    const skinId = requireField(record, 'skin_id', where);
    if (typeof skinId !== 'string' || !skinsById.has(skinId)) {
      throw new CliError(`${where}.skin_id 不是当前换装数据中的 id：${JSON.stringify(skinId)}`);
    }
    if (seen.has(skinId)) throw new CliError(`${where}：skin_id 重复：${JSON.stringify(skinId)}`);
    seen.add(skinId);
    const skin = skinsById.get(skinId);
    if (record.skin_key !== undefined && record.skin_key !== skin.skinKey) {
      throw new CliError(`${where}.skin_key 应为 ${JSON.stringify(skin.skinKey)}`);
    }
    const format = record.format === undefined ? 'skel' : record.format;
    if (!SPINE_FORMATS.includes(format)) {
      throw new CliError(`${where}.format 只支持 ${SPINE_FORMATS.join(' / ')}`);
    }
    const version = record.spine_version;
    if (typeof version !== 'string' || !SPINE_VERSION_RE.test(version)) {
      throw new CliError(`${where}.spine_version 必须形如 4.3.23`);
    }
    const pages = record.atlas_pages;
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new CliError(`${where}.atlas_pages 必须是非空数组`);
    }
    const seenPages = new Set();
    for (const page of pages) {
      if (
        typeof page !== 'string' ||
        !SPINE_PAGE_RE.test(page) ||
        page.split('/').includes('..') ||
        !/\.(png|jpe?g|webp)$/i.test(page)
      ) {
        throw new CliError(`${where}.atlas_pages 含不支持的图集页名：${JSON.stringify(page)}`);
      }
      if (seenPages.has(page)) throw new CliError(`${where}.atlas_pages 重复：${JSON.stringify(page)}`);
      seenPages.add(page);
    }
    records.push({
      skinId,
      skinKey: skin.skinKey,
      format,
      spineVersion: version,
      atlasPages: [...pages],
    });
  });
  return records;
}

async function fetchSpineResource(url, init, label) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        headers: { 'user-agent': USER_AGENT, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(30000),
      });
      if (response.ok || response.status === 404) return response;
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

async function probeSpineForSkin(skin) {
  const dir = `spine/${encodeURIComponent(skin.skinKey)}/`;
  const name = encodeURIComponent(skin.skinKey);
  const atlasUrl = new URL(`${dir}${name}.atlas`, ASSET_BASE_URI).href;
  const skelUrl = new URL(`${dir}${name}.skel`, ASSET_BASE_URI).href;
  const [atlasRes, skelRes] = await Promise.all([
    fetchSpineResource(atlasUrl, { method: 'GET', headers: { accept: 'text/plain' } }, 'spine atlas'),
    fetchSpineResource(skelUrl, { method: 'GET', headers: { range: 'bytes=0-127' } }, 'spine skeleton'),
  ]);
  if (atlasRes.status === 404 && skelRes.status === 404) return null;
  if (atlasRes.status === 404 || skelRes.status === 404) {
    throw new CliError(
      `spine 资源不完整：${skin.skinKey}（atlas HTTP ${atlasRes.status}，skel HTTP ${skelRes.status}）`,
    );
  }
  const atlasText = await atlasRes.text();
  const pages = parseAtlasPages(atlasText, `spine/${skin.skinKey}/${skin.skinKey}.atlas`);
  const header = Buffer.from(await skelRes.arrayBuffer());
  const version = detectSpineVersion(header);
  if (!version) {
    throw new CliError(`无法从 spine/${skin.skinKey}/${skin.skinKey}.skel 文件头识别 spine 版本`);
  }
  return {
    skin_id: skin.id,
    skin_key: skin.skinKey,
    format: 'skel',
    spine_version: version,
    atlas_pages: pages,
  };
}

async function scanSpineRecords(catalog) {
  const started = Date.now();
  const records = [];
  let index = 0;
  let done = 0;
  async function worker() {
    while (true) {
      const current = index;
      index += 1;
      if (current >= catalog.skins.length) return;
      const record = await probeSpineForSkin(catalog.skins[current]);
      if (record) records.push(record);
      done += 1;
      if (done % 500 === 0) log(`spine 探测进度 ${done}/${catalog.skins.length}`);
    }
  }
  await Promise.all(Array.from({ length: SPINE_PROBE_CONCURRENCY }, worker));
  log(
    `spine 探测完成：${catalog.skins.length} 套换装中 ${records.length} 套可用` +
      `（${((Date.now() - started) / 1000).toFixed(1)}s）`,
  );
  return normalizeSpineRecords(records, catalog, 'CDN spine 探测结果');
}

/* -------------------------------------------------------------------------- */
/* 规范条目 -> Manifest v1                                                      */
/* -------------------------------------------------------------------------- */

function renderImageAsset(painting) {
  const uri = iconUri(painting);
  return { type: 'image', uri, thumbnail_uri: uri };
}

function renderSpineAsset(record, skin) {
  const dir = `spine/${encodeURIComponent(skin.skinKey)}/`;
  const name = encodeURIComponent(skin.skinKey);
  return {
    type: 'spine',
    uri: `${dir}${name}.${record.format}`,
    format: record.format,
    spine_version: record.spineVersion,
    atlas_uri: `${dir}${name}.atlas`,
    texture_uris: record.atlasPages.map((page) => `${dir}${page}`),
  };
}

function renderShipItem(ship) {
  const attributes = {
    舰种: ship.typeName,
    稀有度: ship.rarityName,
    阵营: ship.nationalityName,
  };
  if (ship.isNew) attributes['新增'] = '是';
  return {
    id: ship.id,
    links: [],
    name_i18n: { 'zh-CN': ship.name },
    asset: [renderImageAsset(ship.painting)],
    attributes,
  };
}

function skinDisplayName(skin, ship) {
  // 默认换装的源名称通常与舰船名相同；相同时显示“默认”以避免“鞍山 · 鞍山”。
  // 个别默认换装源名称不同（如 死亡主宰 / DEAD MASTER），保留源名称。
  return skin.skinKey === ship.id && skin.name === ship.name
    ? `${ship.name} · 默认`
    : `${ship.name} · ${skin.name}`;
}

function renderSkinItem(skin, ship, spineRecord) {
  const attributes = {
    舰船: ship.name,
    舰种: ship.typeName,
    稀有度: ship.rarityName,
    阵营: ship.nationalityName,
    换装类型: skin.type,
  };
  if (skin.isNew) attributes['新增'] = '是';
  const asset = [renderImageAsset(skin.painting)];
  if (spineRecord) asset.push(renderSpineAsset(spineRecord, skin));

  return {
    id: skin.id,
    links: [{ category: 'ship', id: ship.id }],
    name_i18n: { 'zh-CN': skinDisplayName(skin, ship) },
    asset,
    attributes,
  };
}

function summarizeItem(item, category) {
  const assets = Array.isArray(item.asset) ? item.asset : [item.asset];
  const preview = assets.find((asset) => asset.type === 'image') ?? assets[0];
  return {
    id: item.id,
    category,
    name_i18n: item.name_i18n,
    thumbnail_uri: preview.thumbnail_uri ?? preview.uri,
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

function buildBundle(catalog, spineRecords) {
  const shipsById = new Map(catalog.ships.map((ship) => [ship.id, ship]));
  const skinsById = new Map(catalog.skins.map((skin) => [skin.id, skin]));
  const spineBySkinId = new Map(spineRecords.map((record) => [record.skinId, record]));
  for (const record of spineRecords) {
    if (!skinsById.has(record.skinId)) {
      throw new CliError(`内部错误：spine 记录指向不存在的换装 ${JSON.stringify(record.skinId)}`);
    }
  }

  const shipItems = [...catalog.ships]
    .sort((a, b) => compareCodeUnits(a.id, b.id))
    .map(renderShipItem);

  // 换装按父舰船、换装类型（默认→换装→改造→誓约）、id 排序，便于同舰换装相邻展示。
  const sortedSkins = [...catalog.skins].sort(
    (a, b) =>
      compareCodeUnits(a.shipId, b.shipId) ||
      SKIN_TYPE_ORDER[a.type] - SKIN_TYPE_ORDER[b.type] ||
      compareCodeUnits(a.id, b.id),
  );
  // 有骨架的换装在换装详情的 asset 数组里追加一个 spine 描述符。
  const skinItems = sortedSkins.map((skin) =>
    renderSkinItem(skin, shipsById.get(skin.shipId), spineBySkinId.get(skin.id)),
  );

  const shipSummaries = shipItems.map((item) => summarizeItem(item, SHIP_CATEGORY.key));
  const skinSummaries = skinItems.map((item) => summarizeItem(item, SKIN_CATEGORY.key));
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
  // 双向关联：舰船列出所属全部换装，换装回指舰船。
  // links 中的每一项都是目标索引摘要（id、category、name_i18n、thumbnail_uri）。
  for (const shipItem of shipItems) {
    shipItem.links = skinsByShip.get(shipItem.id) ?? [];
  }
  for (const skin of catalog.skins) {
    const skinItem = skinItemById.get(skin.id);
    const shipSummary = shipSummaryById.get(skin.shipId);
    if (skinItem && shipSummary) skinItem.links = [linkFromSummary(shipSummary)];
  }

  const shipShard = {
    category: SHIP_CATEGORY.key,
    category_name_i18n: { ...SHIP_CATEGORY.name_i18n },
    items: shipSummaries,
  };
  const skinShard = {
    category: SKIN_CATEGORY.key,
    category_name_i18n: { ...SKIN_CATEGORY.name_i18n },
    items: skinSummaries,
  };
  const manifestBase = {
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
  for (const item of shipItems) itemDetails.set(ITEM_REL(SHIP_CATEGORY.key, item.id), item);
  for (const item of skinItems) itemDetails.set(ITEM_REL(SKIN_CATEGORY.key, item.id), item);
  const itemContents = new Map();
  for (const [rel, item] of itemDetails) itemContents.set(rel, serialize(item));

  const uniqueImageUrls = new Set([...shipItems, ...skinItems].map((item) => item.asset[0].uri));
  const spineCount = skinItems.filter((item) => item.asset.some((asset) => asset.type === 'spine')).length;
  return {
    manifestBase,
    shards: {
      ship: shipShard,
      skin: skinShard,
    },
    shipItems,
    skinItems,
    itemDetails,
    itemContents,
    sourceShipIds: catalog.sourceShipIds,
    sourceSkinIds: catalog.sourceSkinIds,
    stats: {
      ...catalog.stats,
      spineCount,
      itemCount: shipItems.length + skinItems.length,
      uniqueImageUrlCount: uniqueImageUrls.size,
    },
  };
}

function expectedRels(bundle) {
  return [
    ...bundle.itemDetails.keys(),
    ...ITEM_CATEGORIES.map((category) => SHARD_REL(category)),
    METADATA_REL,
  ];
}

function materializeFiles(bundle) {
  const files = [];
  for (const [rel, content] of bundle.itemContents) files.push({ rel, content });
  for (const category of ITEM_CATEGORIES) {
    files.push({ rel: SHARD_REL(category), content: serialize(bundle.shards[category]) });
  }
  files.push({
    rel: METADATA_REL,
    content: serialize(bundle.manifestBase),
  });
  return files;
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

function parseRequiredJson(text, label) {
  if (text === null) throw new CliError(`${label} 不存在`);
  try {
    return JSON.parse(stripBom(text));
  } catch (error) {
    throw new CliError(`${label} 不是合法 JSON：${error.message}`);
  }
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
    const prefix = `${SHARD_DIR}/${category}/`;
    for (const [rel, detail] of bundle.itemDetails) {
      if (!rel.startsWith(prefix)) continue;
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
  if (!isI18nText(metadata.game_name_i18n)) add(`${METADATA_REL}：game_name_i18n 必须是至少含一种非空语言的字符串映射`);
  if (!isNonEmptyString(metadata.base_uri)) add(`${METADATA_REL}：base_uri 必须是非空字符串`);
  if (!Array.isArray(metadata.locales) || metadata.locales.length === 0 || metadata.locales.some((locale) => !isNonEmptyString(locale))) {
    add(`${METADATA_REL}：locales 必须是非空语言代码数组`);
  } else if (new Set(metadata.locales).size !== metadata.locales.length) {
    add(`${METADATA_REL}：locales 不得重复`);
  }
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
      if (!Array.isArray(item.asset) || item.asset.length === 0) {
        add(`${where}：asset 必须是非空数组`);
      } else {
        let imageCount = 0;
        const spineAssets = [];
        item.asset.forEach((asset, assetIndex) => {
          const assetLabel = `${where}：asset[${assetIndex}]`;
          if (!isPlainObject(asset)) {
            add(`${assetLabel} 必须是对象`);
            return;
          }
          if (asset.type === 'image') {
            imageCount += 1;
            if (!paintingFromIconUri(asset.uri)) add(`${assetLabel}.uri 不是受支持的相对图标 URI`);
            if (asset.thumbnail_uri !== undefined && !paintingFromIconUri(asset.thumbnail_uri)) {
              add(`${assetLabel}.thumbnail_uri 不是受支持的相对图标 URI`);
            }
            for (const dimension of ['width', 'height']) {
              if (asset[dimension] !== undefined && (!Number.isInteger(asset[dimension]) || asset[dimension] <= 0)) {
                add(`${assetLabel}.${dimension} 必须是正整数`);
              }
            }
          } else if (asset.type === 'spine') {
            spineAssets.push(asset);
            if (!SPINE_FORMATS.includes(asset.format)) {
              add(`${assetLabel}.format 只支持 ${SPINE_FORMATS.join(' / ')}`);
            }
            if (typeof asset.spine_version !== 'string' || !SPINE_VERSION_RE.test(asset.spine_version)) {
              add(`${assetLabel}.spine_version 必须形如 4.3.23`);
            }
            const skeletonUri = asset.uri;
            const skeletonOk =
              typeof skeletonUri === 'string' &&
              /^spine\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.(skel|json)$/.test(skeletonUri);
            if (!skeletonOk) add(`${assetLabel}.uri 必须是 spine/{skinKey}/{skinKey}.skel 或 .json`);
            if (skeletonOk && !skeletonUri.endsWith(`.${asset.format}`)) {
              add(`${assetLabel}.format 与 uri 的扩展名不一致`);
            }
            if (
              typeof asset.atlas_uri !== 'string' ||
              !/^spine\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.atlas$/.test(asset.atlas_uri)
            ) {
              add(`${assetLabel}.atlas_uri 必须是 spine/{skinKey}/{skinKey}.atlas`);
            }
            if (
              skeletonOk &&
              typeof asset.atlas_uri === 'string' &&
              asset.atlas_uri !== `${skeletonUri.replace(/\.(skel|json)$/, '')}.atlas`
            ) {
              add(`${assetLabel}.atlas_uri 必须与骨架同目录同名`);
            }
            if (!Array.isArray(asset.texture_uris) || asset.texture_uris.length === 0) {
              add(`${assetLabel}.texture_uris 必须是非空数组`);
            } else {
              const dir = skeletonOk ? skeletonUri.slice(0, skeletonUri.lastIndexOf('/') + 1) : null;
              asset.texture_uris.forEach((uri, textureIndex) => {
                const ok =
                  typeof uri === 'string' &&
                  SPINE_PAGE_RE.test(uri) &&
                  dir !== null &&
                  uri.startsWith(dir) &&
                  !uri.split('/').includes('..') &&
                  /\.(png|jpe?g|webp)$/i.test(uri);
                if (!ok) add(`${assetLabel}.texture_uris[${textureIndex}] 必须是骨架同目录下的图片相对路径`);
              });
            }
            if (asset.thumbnail_uri !== undefined && !paintingFromIconUri(asset.thumbnail_uri)) {
              add(`${assetLabel}.thumbnail_uri 不是受支持的相对图标 URI`);
            }
          } else {
            add(`${assetLabel}.type 必须是 "image" 或 "spine"`);
          }
        });
        const first = item.asset[0];
        if (!isPlainObject(first) || first.type !== 'image' || imageCount === 0) {
          add(`${where}：asset 数组必须至少包含一个 image，且首项为 image（列表缩略图）`);
        }
        if (category === SHIP_CATEGORY.key && spineAssets.length > 0) {
          add(`${where}：舰船条目的 asset 不允许包含 spine`);
        }
        if (category === SKIN_CATEGORY.key && spineAssets.length > 1) {
          add(`${where}：换装条目最多包含一个 spine 资源`);
        }
        for (const asset of spineAssets) {
          const skinKey = id.split('@').slice(1).join('@');
          const dir = `spine/${encodeURIComponent(skinKey)}/`;
          if (typeof asset.uri === 'string' && !asset.uri.startsWith(dir)) {
            add(`${where}：spine 资源必须位于 ${dir} 下`);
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
  let spineCount = 0;
  for (const category of ITEM_CATEGORIES) {
    for (const item of parsed.items[category].values()) {
      const assets = Array.isArray(item.asset) ? item.asset : [item.asset];
      const image = assets.find((asset) => asset.type === 'image') ?? assets[0];
      urls.add(image.thumbnail_uri ?? image.uri);
      spineCount += assets.filter((asset) => asset.type === 'spine').length;
    }
  }
  const ids = new Set([...shipItems, ...skinItems].map((item) => item.id));
  return {
    shipCount: shipItems.length,
    skinCount: skinItems.length,
    spineCount,
    itemCount: shipItems.length + skinItems.length,
    uniqueIdCount: ids.size,
    uniqueImageUrlCount: urls.size,
  };
}

function compareActualToExpected(actual, expected) {
  const problems = [];
  if (!jsonEqual(actual.metadata, expected.manifestBase)) {
    problems.push(`${METADATA_REL}：内容与当前源数据的生成结果不一致`);
  }
  for (const category of ITEM_CATEGORIES) {
    const expectedShard = expected.shards[category];
    const actualShard = actual.shards[category];
    if (!jsonEqual(actualShard, expectedShard)) {
      problems.push(`${SHARD_REL(category)}：分片内容与当前源数据的生成结果不一致`);
    }
    const expectedItems = new Map();
    const prefix = `${SHARD_DIR}/${category}/`;
    for (const [rel, detail] of expected.itemDetails) {
      if (rel.startsWith(prefix)) expectedItems.set(detail.id, detail);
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
/* 生成                                                                         */
/* -------------------------------------------------------------------------- */

function logSourceSummary(catalog) {
  const types = catalog.stats.skinTypeCounts;
  log(
    `源数据：舰船 ${catalog.stats.shipCount} 条、换装 ${catalog.stats.skinCount} 条；` +
      `换装类型 默认 ${types['默认']} / 换装 ${types['换装']} / 改造 ${types['改造']} / 誓约 ${types['誓约']}；` +
      `新增标记 舰船 ${catalog.stats.newShipCount} / 换装 ${catalog.stats.newSkinCount}`,
  );
}

async function generate(expected) {
  const outDir = REPO_ROOT;
  const rels = expectedRels(expected);
  const existing = await readOutputTexts(outDir, rels);

  // 产物完全确定：仅写入内容发生变化的文件，内容未变时保持原文件不动。
  const outputs = materializeFiles(expected);
  const pending = outputs.filter((file) => existing[file.rel] !== file.content);
  const staleFiles = await findStaleItemFiles(outDir, expected);

  if (pending.length > 0) {
    await writeFiles(outDir, pending);
    const itemWrites = pending.filter(
      (file) => file.rel.startsWith(`${SHARD_DIR}/`) && !file.rel.endsWith('/_index.json'),
    ).length;
    log(
      `写入 ${pending.length} 个文件（元数据 / 分片 ${pending.length - itemWrites} 个，条目详情 ${itemWrites} 个）`,
    );
  } else {
    log('文件内容与生成结果一致，未写入任何文件。');
  }
  for (const rel of staleFiles) {
    await unlink(path.join(outDir, ...rel.split('/')));
  }
  if (staleFiles.length > 0) log(`删除 ${staleFiles.length} 个已不存在的过期条目文件`);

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
    `实际产物自检通过：ship ${summary.shipCount} 条、skin ${summary.skinCount} 条（其中含 spine 资源 ${summary.spineCount} 套），共 ${summary.itemCount} 条 / ` +
      `${summary.uniqueIdCount} 个唯一 id / ${summary.uniqueImageUrlCount} 个唯一图标 URL；` +
      'id 唯一、索引摘要含 attributes、图片与 spine URI 相对 base_uri 且格式受支持、links 与摘要一致且引用有效、全部条目与源数据 key 一一对应',
  );
  log(`完成：${displayPath(path.join(outDir, METADATA_REL))}（共 ${expected.stats.itemCount} 条）`);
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

  log(`输出目录 ${displayPath(REPO_ROOT)}`);
  const source = await loadSourceData();
  log(`数据源：${source.label}（option / ship / skin / new）`);

  const catalog = buildCatalog(source.raw);
  logSourceSummary(catalog);
  const spineRecords = await scanSpineRecords(catalog);
  const expected = buildBundle(catalog, spineRecords);
  log(
    `生成结果：ship ${expected.stats.shipCount} 条；skin ${expected.stats.skinCount} 条（其中含 spine 资源 ${expected.stats.spineCount} 套；唯一图标 URL ${expected.stats.uniqueImageUrlCount} 个，` +
      `非父级前缀换装 key ${expected.stats.nonPrefixedSkinCount} 条，名称首尾空白 trim ${expected.stats.trimmedNameCount} 处）`,
  );

  await generate(expected);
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
