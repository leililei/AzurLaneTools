# 碧蓝航线工具箱

[https://al.pelom.cn](https://al.pelom.cn)

此应用仅供学习，请勿用作其他用途

TODO

- [ ] 响应式
- [ ] i18n
- [x] 图鉴
- [ ] 档案
  - [x] 数值
  - [x] Spine
  - [x] 立绘
  - [ ] 差分立绘
  - [ ] 动态立绘
  - [ ] live2d
  - [ ] 语音
- [ ] 计算器
  - [x] exp
  - [x] cd
- [ ] 编队
- [x] 排行榜
- [ ] 收藏
  - [x] 画廊
  - [x] bgm
- [ ] 记录
  - [x] 人气投票
  - [ ] pixiv
  - [ ] 流水
- [ ] 小游戏
  - [x] JUUs
  - [x] Chat
- [x] 关于

## 资源清单（pages 分支）

`pages` 分支在根目录发布 Anime Archive Manifest v1（metadata / shard / item 三级）：

- `_anime_archive.manifest.json`：根元数据（`game_id: "azur-lane"`、`locales`、`base_uri` 指向 R2 CDN）
- `_anime_archive/ship/_index.json`、`_anime_archive/skin/_index.json`：分片摘要
- `_anime_archive/ship/{id}.json`、`_anime_archive/skin/{id}.json`：逐条完整详情（`ship` 915 条、`skin` 2,544 条）

清单由 `_anime_archive.build.mjs` 从公开 CDN 的 `option` / `ship` / `skin` / `new`
数据生成，条目之间的关联使用 `links` 对象数组：舰船列出所属全部换装，换装回指舰船
（如 `{ "category": "ship", "id": "..." }`），不使用旧的 `parent_category` / `parent_id`。

```powershell
node _anime_archive.build.mjs
node _anime_archive.build.mjs --check
```

脚本默认把产物写到仓库根目录；`--offline` 可改用本地数据目录，`--no-image-check` 可关闭
图标 HEAD 抽检。发布时提交元数据、分片、逐条详情与脚本，图片仍直接链接上游 CDN。
