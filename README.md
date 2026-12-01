# ubo-list-mirror

把 [`BlueSkyXN/AdGuardHomeRules`](https://github.com/BlueSkyXN/AdGuardHomeRules)
的 `all.txt` 修好，产出 uBlock Origin 能真正加载的列表。

## 上游为什么在 uBO 里永远 `0 / 0`

1. **`!#include` 指向一个不存在的文件**

   `all.txt` 第 471499 行：

   ```
   !#include nocoin-ublock.txt
   ```

   `nocoin-ublock.txt` 在仓库里从来没有存在过（master / main 都是 404，
   按路径查 commits = 0）。仓库里实际的文件是
   `Rules/NoCoin Filter List.txt`。

   uBlock Origin 对此的处理是**整张列表作废**：

   ```js
   // ubo/js/assets.js:479-487
   const part = allParts.find(part => typeof part === 'object' && part.error !== undefined);
   if ( part !== undefined ) {
       return { url: mainlistURL, content: '', error: part.error };
   }
   ```

   `content` 变成空串 → 解析出 0 条规则 → 页面永远显示 `0 / 0`，
   而且因为"没抓到东西"，它连缓存都不会写，于是永远不会自愈。

   uBO 没有"忽略 include 失败"的开关（`assets.js` 里只有
   `processIncludeDirectives` 一处实现，没有开关分支）。

2. **`[Adblock Plus 2.0]` 必须是第一行**

   uBO 靠它判定"这是过滤器列表"。任何注释插在它上面，同样得到 0 条。

## 这个仓库做什么

`scripts/build.mjs`：

- 拉取上游 `all.txt`
- 递归展开 `!#include`：
  - `nocoin-ublock.txt` → `Rules/NoCoin%20Filter%20List.txt`（真实存在）
  - `cjx-ublock.txt` → 丢弃（上游从未提供该文件）
  - 用 `seen` 集合打断自引用循环
- 强制把 `[Adblock Plus 2.0]` 放回第 1 行
- 删掉上游的 `! Expires:`，写自己的 `! Expires: 12 hours`
- 发布前自检：`!#include` 残留必须为 0、行数必须 > 1000，否则构建失败

## 产物

| 位置 | 用途 |
| --- | --- |
| `dist/all.txt` | 工作流里构建出的成品（不提交到 `main`） |
| `dist/meta.json` | 构建元数据：字节数、行数、include 替换统计 |
| `dist` 分支 | 每次构建后强制推送，`all.txt` + `meta.json` 常驻 |
| Actions artifact `all-txt` | 每次构建的附件，保留 30 天 |

订阅地址（`dist` 分支 raw）：

```
https://raw.githubusercontent.com/TheKillervv/ubo-list-mirror/dist/all.txt
```

> 私有仓库的 raw 需要带 token，uBO 无法直接订阅。
> 三种取用方式见下。

## 怎么给 uBO 用

**A. 仓库转公开**（最省事）

Settings → General → 底部 Danger Zone → Change visibility → Public，
然后把上面的 raw 地址填进 uBO 的「导入…」。

**B. 保持私有，走 GitHub API + token**

```bash
curl -H "Authorization: Bearer $GITHUB_TOKEN" \
     -H "Accept: application/vnd.github.raw" \
     https://api.github.com/repos/TheKillervv/ubo-list-mirror/contents/all.txt?ref=dist \
     -o all.txt
```

配合本机的 `agr-mirror`（`serve.mjs`）把 token 请求包在本地 HTTP 后面，
uBO 订阅 `http://127.0.0.1:8787/all.txt` 即可 —— token 不进浏览器。

**C. 本地定期跑 Actions，下载 artifact 再用本地服务喂**

```bash
gh run download --repo TheKillervv/ubo-list-mirror \
                --name all-txt --dir ./agr-mirror/cache
```

## 本地跑

```bash
node scripts/build.mjs            # 联网构建
node scripts/build.mjs --offline  # 只保留 dist/all.txt，不联网
```

零依赖，Node >= 18（用全局 `fetch`）。
