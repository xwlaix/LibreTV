# 服务端接口示例（NAS 端真实响应）

> 2026-12-11 从运行中的实例（LibreSpark/LibreTV v2.24.3）抓取，敏感值已脱敏。
> 配合 [APP-CONTRACT.md](APP-CONTRACT.md)（TV 客户端源清单端点）一起看。
> 客户端（xwlaix/librettv-tv）改造时可以直接照这些形状写解析。

## 0. 约定

- 基址：局域网 `http://192.168.31.102:8300`；外网 `https://tv.19930303.xyz:8000`（网关反代，行为一致）。
- **只有 `/api/status` 免登录**；其余接口都要 `Cookie: ltv_session=...`。
- 未登录：`401 {"error":"未登录"}`。
- 所有响应 UTF-8；`Content-Type: application/json`（代理接口除外，见 §7）。

## 1. `GET /api/status`（免登录）

```json
{
  "passwordRequired": true,
  "verified": false,
  "version": "2.24.3",
  "defaultSources": [
    { "key": "env_0", "name": "母鸡资源", "url": "https://mujiziyuan00.com/api.php/provide/vod", "isAdult": false },
    { "key": "env_1", "name": "芒果资源", "url": "https://caiji.mgzyapi.com/api.php/provide/vod", "isAdult": false }
  ],
  "defaultLiveSources": [
    { "key": "envlive_0", "name": "央视+卫视+地方", "url": "https://peterhchina.github.io/iptv/CNTV-V4.m3u", "epg": "https://peterhchina.github.io/iptv/EPG.xml" }
  ],
  "defaultSubscriptions": [],
  "defaultRecommendSource": null,
  "defaultImageMode": null
}
```

带 cookie 时 `verified` 变成 `true`。`defaultSubscriptions` 目前是空数组（**不要**据此去调 `/api/source-list`）。

## 2. `POST /api/auth`

```http
POST /api/auth
Content-Type: application/json

{"password":"<访问口令>"}
```

```http
HTTP/1.1 200 OK
set-cookie: ltv_session=<REDACTED>; Path=/; Expires=...; Max-Age=7776000; HttpOnly; SameSite=lax

{"success":true}
```

- 密码错：`401 {"success":false,"error":"密码错误"}`；登录限流 10 次/10 分钟（`429`）。
- 没设 `PASSWORD`：`503 {"success":false,"error":"服务器未设置 PASSWORD 环境变量，请联系管理员配置"}`。
- Cookie 名 `ltv_session`，取 `Set-Cookie` 里 `;` 之前的部分即可。

## 3. `POST /api/search`（聚合搜索，替代客户端自己扇出）

```http
POST /api/search
Cookie: ltv_session=...
Content-Type: application/json

{
  "wd": "庆余年",
  "sources": [
    { "name": "吉吉资源", "url": "https://caiji.jjzyapi.com/api.php/provide/vod" },
    { "name": "不存在的源", "url": "https://192.0.2.1/api.php/provide/vod" }
  ],
  "filterAdult": true
}
```

```json
{
  "list": [
    {
      "sourceName": "吉吉资源",
      "vodId": "35210",
      "name": "庆余年 第二季",
      "pic": "https://pic.jijizyimg.com/upload/vod/20250417-1/1d67fa9821f15cdf616a6810739e0ea6.jpg",
      "typeName": "国产剧",
      "year": "2024",
      "area": "大陆",
      "remarks": "已完结",
      "sourceUrl": "https://caiji.jjzyapi.com/api.php/provide/vod"
    }
  ],
  "failures": [
    { "error": "The operation was aborted due to timeout", "timedOut": true }
  ]
}
```

要点：
- `sourceUrl` 可以直接拿来构造客户端的 `Source`；`vodId` 用于详情。
- **`failures` 里不一定有 `sourceUrl`**：有时是 `{"sourceKey":"env_<下标>","error":"...","timedOut":true}`（下标对应请求里 `sources` 数组），
  有时连 `sourceKey` 都没有（只有 `error` + `timedOut`）。客户端按"有 sourceKey 就映射、没有就当作'某个源失败'"处理。
- 服务端单页 8s 超时、每源 10s 总死线；一个源失败不影响其他源。

## 4. `GET /api/detail`（含 videoInfo，替代 `ac=videolist&ids=`）

```http
GET /api/detail?id=35210&source=%7B%22name%22%3A%22%E5%90%89%E5%90%89%E8%B5%84%E6%BA%90%22%2C%22url%22%3A%22https%3A%2F%2Fcaiji.jjzyapi.com%2Fapi.php%2Fprovide%2Fvod%22%7D
Cookie: ltv_session=...
```

```json
{
  "episodes": [
    "https://svip.jijiplay12.com/90ccff10/20250417/13478/index.m3u8",
    "https://svip.jijiplay12.com/f0ade77b/20250417/13479/index.m3u8",
    "https://svip.jijiplay12.com/15134fab/20250417/13480/index.m3u8"
  ],
  "videoInfo": {
    "title": "庆余年 第二季",
    "cover": "https://pic.jijizyimg.com/...jpg",
    "desc": "<p>该剧改编自猫腻同名畅销小说……</p>",
    "typeName": "国产剧",
    "year": "2024",
    "area": "大陆",
    "director": "孙皓",
    "actor": "张若昀,李沁,陈道明,……",
    "remarks": "已完结",
    "sourceName": "吉吉资源",
    "sourceUrl": "https://caiji.jjzyapi.com/api.php/provide/vod"
  }
}
```

- `source` 是 **JSON 编码的 `{name,url}`**（URL-encode 一次）。
- `episodes` 是**纯字符串数组**（播放地址）；`desc` 是 HTML 片段，客户端要自己 strip。

## 5. `GET /api/douban`（服务端代理，比客户端直连豆瓣稳）

```http
GET /api/douban?type=movie&tag=%E7%83%AD%E9%97%A8&pageStart=0&pageSize=2
Cookie: ltv_session=...
```

```json
{ "items": [
  { "id": "37154591", "title": "泥面人", "cover": "https://img2.doubanio.com/...jpg", "rating": "7.6", "isTv": false },
  { "id": "37168181", "title": "峡湾",  "cover": "https://img9.doubanio.com/...jpg", "rating": "8.0", "isTv": false }
] }
```

## 6. `GET /api/live/playlist`（服务端解析 M3U，替代客户端自己拉+解析）

```http
GET /api/live/playlist?url=https%3A%2F%2Fpeterhchina.github.io%2Fiptv%2FCNTV-V4.m3u
Cookie: ltv_session=...
```

```json
{
  "channels": [
    { "id": "CCTV13", "name": "CCTV13", "url": "http://ali-m-l.cztv.com/.../1080p.m3u8", "logo": "https://tb.zbds.top/logo/CCTV13.png", "group": "央视频道", "tvgId": "CCTV13", "rawName": "CCTV13" }
  ],
  "groups": ["央视频道", "卫视频道", "..."]
}
```

## 7. `GET /api/proxy?url=<URLEncoder 编码>`（要 cookie）

行为（都已实测）：

| 场景 | 结果 |
|---|---|
| 代理 **m3u8** | ✅ 会**改写播放列表**：变体 URI 变成 `/api/proxy?url=<编码后的绝对地址>`，分片也回实例 |
| 代理图片 / JSON / HTML | ✅ 原样透传（`Content-Type` 跟随上游） |
| 代理**内网/保留地址** | ❌ `400 {"error":"无效的 URL"}`（SSRF 防护）——**客户端必须"非 2xx 也回退直连"** |
| 上游失败 | `502`，body 形如 `代理请求失败: 上游请求失败: ...` |
| **Referer** | ⚠️ 代理路径**不带 Referer**（客户端直连时是带源站 origin 的）。目前**没有** `referer=` 参数 |

> 关于 Referer（第 7 条待确认项）：**当前不支持传参**。建议客户端播放保持「直连优先、代理仅兜底」；
> 如果确实需要，我可以给 `/api/proxy` 加一个可选 `referer=` 参数（服务端按它设置上游 Referer）。

## 8. `GET /api/source-list?url=`（注意语义）

这是**订阅导入**接口，不是源清单。不带 `url` 时：`400 {"error":"无效的订阅地址"}`。
我们当前 `defaultSubscriptions` 为空，客户端不会走到这里；将来若填了订阅，客户端每次同步都会调它（可能有导入副作用）。

## 9. 客户端「第一批」不依赖服务端，可直接改

1. 代理非 2xx（400/401/403/5xx）也回退直连；
2. 代理播放多 base 回退（现在只用 `activeBase()`，记录的是局域网地址时离家即失效）；
3. 源 key 用稳定标识（现在是 URL 哈希，我们换域名/镜像时用户开关会被重置）；
4. 扫码一次性 Token + 设置弹窗不再预填明文密码；
5. 直播源 GBK 回退 + 明确标注不支持 EPG。

「第二批」所需的服务端形状，见本文 §3/§4/§5/§6 与 [APP-CONTRACT.md](APP-CONTRACT.md)。
