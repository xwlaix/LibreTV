# TV 客户端源清单接口（`/tv-sources.json`）

> 面向原生 TV 客户端（[xwlaix/librettv-tv](https://github.com/xwlaix/librettv-tv) 等）。
> 三个入口共用 `src/lib/tv-sources.ts`，区别只在「要不要带成人源」与「是否仅限局域网」。

## 1. 三个入口

| 路径 | 权限 | 内容 |
|---|---|---|
| `GET /tv-sources.json` | 公网可取 | 主清单：预置点播源 + 直播源，**绝不含成人源** |
| `GET /tv-adult-sources.json` | **仅局域网**（或 `?k=<ADULT_LIST_TOKEN>`） | 只有成人源（`isAdult:true`） |
| `GET /tv-sources-lan.json` | **仅局域网**（或 `?k=<ADULT_LIST_TOKEN>`） | **二合一**：主清单 + 成人源 |

> **为什么需要二合一**：TV 客户端同步时只取**第一个成功的清单地址**就返回，无法把两个清单合并；
> 而成人清单又只能局域网取。所以给局域网一个二合一入口。
> 推荐客户端把 `sources_urls` 配成：
> `http://<局域网地址>/tv-sources-lan.json,https://<外网地址>/tv-sources.json`
> → 在家拿全量（成人默认关），出门自动回落公网清单。

三个入口都带 `ETag` / `Last-Modified` / `Cache-Control: public, max-age=60` / `Access-Control-Allow-Origin: *`，
支持 `If-None-Match` → `304`，`OPTIONS` 预检返回 `204`（允许 `If-None-Match` 头）。

## 2. 响应形状

```jsonc
{
  "name": "LibreTV 源清单",
  "version": 2,
  "generatedAt": "2026-12-11T06:19:00.000Z",
  "staleAfterMinutes": 720,
  "counts": { "sources": 13, "liveSources": 5 },
  "instance": {
    "version": "2.24.3",
    "lan": "http://192.168.31.102:8300",
    "wan": "https://tv.example.com",
    "passwordRequired": true,
    "auth": { "method": "POST", "path": "/api/auth", "body": { "password": "<访问口令>" }, "cookie": "ltv_session" },
    "endpoints": {
      "status": "/api/status", "search": "/api/search", "detail": "/api/detail", "proxy": "/api/proxy",
      "sourceList": "/tv-sources.json", "adultList": "/tv-adult-sources.json"
    }
  },
  "sources": [
    {
      "name": "示例源", "url": "https://example.com/api.php/provide/vod",
      "detail": "", "isAdult": false,
      // 以下三项**可选**，来自 SOURCE_META_FILE（外部流水线生成），没有就不出现
      "quality": { "landscape": "1920x1080", "bitrateKbps": 2070, "score": 73 },
      "health": { "okStreak": 35, "failStreak": 0, "lastOk": "2026-12-11T05:49:53.000Z", "why": null },
      "mirrorOf": "另一个源"
    }
  ],
  "liveSources": [ { "name": "示例直播源", "url": "https://example.com/list.m3u", "epg": "https://example.com/epg.xml" } ],
  "notes": { "adult": "...", "filterAdult": "...", "quality": "...", "health": "...", "mirrorOf": "...", "refresh": "..." }
}
```

- `quality`：实测清晰度（横屏分辨率 + 码率 + 打分），可用于排序或打标签。
- `health`：连续成功/失败次数与上次成功时间；`failStreak>=3` 且久未成功可考虑置灰。
- `mirrorOf`：与哪个源是**同一个内容库**（不同 CDN），可折叠或只留一个。
- 成人条目额外可能带 `verified` / `catalogueItems` / `catalogueTotal` / `playable`（仅标注，不影响是否保留）。
- **未知字段一律忽略**：服务端后续加字段不会破坏老客户端。

## 3. 成人端点的访问控制

放行顺序（`adultAllowed()`）：

1. `?k=<ADULT_LIST_TOKEN>`（恒定时间比较）—— 远程取用的逃生口；
2. `ADULT_LIST_PUBLIC=1` —— 显式全放行（**不建议**）；
3. 来源 IP 是私网/回环（RFC1918、127/8、169.254/16、`::1`、fc00::/7、fe80::/10）；
4. `ADULT_ALLOW_CIDRS` 命中（IPv4 CIDR 或单地址）。

来源 IP 取 `x-forwarded-for` 第一段 → `x-real-ip` → `cf-connecting-ip`。
**回环来源（127.0.0.0/8、`::1`）还要看 Host**：只有 Host 命中 `ADULT_LOCAL_HOSTS`
（默认 `localhost,127.0.0.1,::1,192.168.31.102,172.17.0.1,172.22.0.1`）才放行 ——
否则「经隧道/本机反代绕进来的公网请求」会被误判成局域网，导致成人清单泄漏。
**直连且反代没带 XFF 时拿不到 IP，按"不是局域网"拒绝**（返回 403，body 带 `why` 说明）——
这种情况请把实例放在会带 XFF 的反代后面，或用 token。

## 4. 相关环境变量

见 `.env.example`：`DEFAULT_ADULT_SOURCES`、`SOURCE_META_FILE`、`ADULT_LIST_TOKEN`、
`ADULT_ALLOW_CIDRS`、`ADULT_LIST_PUBLIC`、`INSTANCE_LAN_URL`、`INSTANCE_WAN_URL`。

## 5. 其它已核实的行为（客户端可以依赖）

| 事项 | 结论 |
|---|---|
| `/api/proxy` 会**改写 m3u8**（变体 URI 变成 `/api/proxy?url=<编码绝对地址>`） | ✅ |
| 豆瓣经 `/api/proxy` 可取（无需 Referer） | ✅ |
| `/api/detail?id=&source=` 返回 `{episodes:[字符串], videoInfo:{...}}` | ✅ |
| `/api/search` 的 `failures` 里是 `sourceKey`（形如 `env_<下标>`），**不是** `sourceUrl`，有时连 `sourceKey` 都没有 | ⚠️ 客户端按 `sources` 数组下标映射 |
| `/api/proxy` 代理**内网/保留地址** | ⚠️ 被 SSRF 防护拒绝（400）——客户端应"非 2xx 也回退直连" |
| `/api/source-list?url=` 是「订阅导入」，不是源清单 | ⚠️ 语义不同 |
