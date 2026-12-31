# 碧蓝航线工具箱

[https://al.pelom.cn](https://al.pelom.cn)

此应用仅供学习，请勿用作其他用途

## 资源清单（pages 分支）

`pages` 分支在根目录发布 Anime Archive Manifest v1（metadata / shard / item 三级）：

- `_anime_archive.manifest.json`：根元数据（`game_name_i18n`、`locales`、`base_uri` 指向 R2 CDN、`shards: ship, skin`）
- `_anime_archive/{ship,skin}/_index.json`：分片摘要
- `_anime_archive/{ship,skin}/{id}.json`：逐条详情

清单由 `_anime_archive.build.mjs` 生成（无参数即生成全部内容，`--help` 查看说明）：从公开 CDN
读取 `option` / `ship` / `skin` / `new` 数据，并探测同一 CDN 上的 Spine 资源
（`spine/{skinKey}/{skinKey}.skel` / `.json` + `.atlas` + 图集页），把产物写回仓库根目录后从
磁盘读回做结构自检。发布时提交元数据、分片、逐条详情与脚本；图片、骨架、图集与贴图由上游
CDN 提供。

```powershell
node _anime_archive.build.mjs
```

### 条目详情与 Spine

- 条目详情包含 `id`、`links`、`name_i18n`、`asset`、`attributes`（以及可选的 `source_url`）；
  输出字段遵循 Manifest v1 规范，游戏与分类由来源登记和文件路径确定。
- 舰船列出所属全部换装，换装回指舰船；`links` 是对象数组，每项为目标条目的索引摘要
  （`id`、`category`、`name_i18n`、`thumbnail_uri`）。
- `asset` 是资源对象数组。首项为 `type: "image"` 的图标 / 缩略图；换装在 CDN 上存在 Spine
  资源时，第二项为 `type: "spine"` 描述符：

```json
{
  "id": "duwei@duwei_2",
  "links": [],
  "name_i18n": { "zh-CN": "杜威 · 夏日憧憬" },
  "asset": [
    { "type": "image", "uri": "shipicon/duwei_2.png", "thumbnail_uri": "shipicon/duwei_2.png" },
    {
      "type": "spine",
      "uri": "spine/duwei_2/duwei_2.skel",
      "format": "skel",
      "spine_version": "4.3.23",
      "atlas_uri": "spine/duwei_2/duwei_2.atlas",
      "texture_uris": ["spine/duwei_2/duwei_2.png"]
    }
  ],
  "attributes": { "舰船": "杜威", "舰种": "驱逐", "稀有度": "稀有", "阵营": "白鹰", "换装类型": "换装" }
}
```

Spine 描述符字段：`uri`（`.skel` 或 `.json`）、`format`、`spine_version`（取自骨架文件头）、
`atlas_uri`、`texture_uris`（按 atlas 声明顺序）。所有 URI 相对根元数据的 `base_uri`；
Spine 描述符按 CDN 可用性附加在换装的 `asset` 数组中。
