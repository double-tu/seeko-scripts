# Seeko Scripts

Seeko 的代理工具协同脚本与模块。当前只实现 Egern，使用原生 YAML + JavaScript；Surge、Quantumult X（圈 X）、Loon 等后续按各自运行时单独实现。

公开仓库：[double-tu/seeko-scripts](https://github.com/double-tu/seeko-scripts)。模块和脚本下载地址见下文；Egern 真机实际连通/入库仍待验收。

## 文件

- `egern/seeko-bridge.yaml`：整合版通用模块（含控制通路 + 小红书默认接口范围），已有订阅直接刷新即可更新；脚本通过 `script_url` 引用独立文件 `egern/seeko-bridge.js`，不在 YAML 中内联脚本文本。
- `egern/seeko-bridge-core.yaml`：独立核心模块（仅控制通路 `bridge.seeko.internal` 与 `BRIDGE_TOKEN`，不含业务站点 MITM）。
- `egern/sources/xiaohongshu.yaml`：独立小红书采集模块（仅小红书 MITM、目标域名禁用 UDP/443 QUIC 与剥离 `Alt-Svc`，并引用独立脚本 `egern/seeko-bridge.js`），与 `seeko-bridge-core.yaml` 搭配使用，方便后续按平台独立增删来源。
- `egern/seeko-bridge.js`：Egern 独立原生脚本，控制请求用 `ctx.respond`，响应匹配后按预算分片（含评论分页分片）进入有界暂存。
- `rules/xiaohongshu-ios.json`：小红书 iOS `seeko.mapping/1` 规则包（rev 14，含纯图评论支持），可在 Seeko「设置 → 来源规则包 → 从链接安装」直接订阅更新。
- `egern/test-*.mjs`：Node 测试，模块测试使用 Ruby 标准 YAML 库，不安装 npm 依赖。
- `scripts/check-seeko.py`：只读检查 App 仓库内置副本是否与本仓库一致。

## 手机配置

1. 保持 Egern 的现有代理配置，不用本模块替换整个配置。协同时不启动 Seeko 原生 VPN 采集。
2. Seeko → 设置 → 外部代理协同（Egern），复制本机配对密钥。确认需要解析的来源规则包已经安装。
3. 在 Egern → 模块添加下方模块地址并启用；打开该模块的设置，将复制的密钥填入 `Seeko 配对密钥`。该设置通过模块级 env 同时作用于两个脚本。
4. Egern 开启 MITM，并安装/信任 Egern 自己的 CA。若已配好可沿用；不要用 Seeko CA 替代。仅使用模块限定的目标域名，不需要全局抓包。
5. Seeko 中刷新，预期显示桥接已就绪。去目标 App 刷新帖子、点开评论，再回 Seeko 点「拉取并整理」。

临时断连/证书问题可将 Seeko 的桥接地址切到 HTTP (Local) 排查控制通路；目标 App 的 HTTPS 内容采集仍需要 Egern 的 MITM 和证书，HTTP 控制地址不会绕过此要求。

`bridge.seeko.internal` 没有公网 DNS 记录。模块为这个精确域名提供保留测试地址 `192.0.2.1` 映射和 DIRECT 规则，让普通隧道流量也能进入 Egern 的请求脚本；该地址不是第三方公网服务，也不要求手机监听 HTTP 端口。不要映射成 `127.0.0.1`：回环流量可能绕过隧道，导致脚本无法接管。旧模块更新后，重连一次 Egern，再刷新 Seeko；更新远程模块不要求更新已经支持 `seeko.bridge/1` 的 App。

若仍未检测到桥接，可在 Safari 打开 `http://bridge.seeko.internal/v1/status`，无需填写密钥。脚本执行时应返回带 `unauthorized` 或 `bridge_token_not_configured` 的 JSON；这说明入口已通，但不代表配对或同步成功。若仍提示找不到服务器，请检查 Egern 已连接、配置已生效，以及主配置是否将该域名排除在隧道外，并查看连接与脚本日志。不要把密钥放进网址。

### 下载与导入地址

- 整合模块（推荐快速接入 / 兼容旧订阅）：`https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/seeko-bridge.yaml`
- 拆分模块（核心控制 + 独立站点）：
  - 核心模块：`https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/seeko-bridge-core.yaml`
  - 小红书来源模块：`https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/sources/xiaohongshu.yaml`
- 独立脚本：`https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/seeko-bridge.js`
- 小红书 App 规则包（rev 14，Seeko 内「从链接安装」）：`https://raw.githubusercontent.com/double-tu/seeko-scripts/main/rules/xiaohongshu-ios.json`

> 模块已对小红书采集域名（`rec/edith/so.xiaohongshu.com`）添加精确的 `UDP 443 -> REJECT` 与响应头剥离 `Alt-Svc`，强制回退至 TCP HTTP/2，避免客户端走 HTTP/3（QUIC）绕过 Egern MITM 导致评论漏抓。更新模块后建议重启一次小红书以清除内存里的 QUIC 缓存。

可在支持自定义 URL 的浏览器/快捷指令打开：

```text
egern:/modules/new?name=Seeko%20Bridge&url=https%3A%2F%2Fraw.githubusercontent.com%2Fdouble-tu%2Fseeko-scripts%2Fmain%2Fegern%2Fseeko-bridge.yaml
```

这是打开 Egern 的添加模块页面，不代表自动安装成功；密钥在 Egern 本地填写，不放入下载链接。通用模块当前带小红书默认接口范围；若 Seeko 的来源规则包有变化，使用下述个性化导出获取实际范围。

### 不依赖公开仓库的本地导入

Seeko 可导出 `seeko-bridge.js` 和个性化 `seeko-bridge-egern.yaml`。将脚本放到 Egern 能读取的本地位置，在 Seeko 的脚本路径中填写该位置后重新导出 YAML，或修改 YAML 中两处 `script_url`。再将 YAML 作为模块导入 Egern。默认 `./seeko-bridge.js` 仅在 Egern 实际解析该路径且文件已放对位置时有效；两个文件只保存在 iOS「文件」App，并不等于 Egern 已取得访问权。

个性化 YAML 自动包含本机密钥、参数和已安装规则包匹配范围。**它是个人配置，不要上传到本仓库或共享链接。** `.gitignore` 已忽略 App 默认导出的个人配置文件名。

## 可调整项

模块设置中可编辑 `BRIDGE_TOKEN`、`MAX_ITEMS`、`MAX_TOTAL_BYTES`、`MAX_ENTRY_BYTES`。默认暂存 120 条/3,500,000 字节，单条 240,000 字节；脚本仍执行内部安全上限。Egern 的 `default_value` 只是输入提示，实际默认值在脚本 env 中。

暂存满时淘汰最早条目，需定期打开 Seeko 拉取。主要保留文字/评论和部分交互，未实现完整原图或所有浏览路径。拉取后仅在 Seeko 本地入库确认后发送 ack；失败/中断的流程需以实际同步结果为准。

- 密钥未设置：显示未配置，不返回暂存内容；旧模板占位字符串也会拒绝。
- 密钥不一致：返回未授权，重新复制密钥到模块设置。
- 无法连接：检查模块开关、Egern 连接、脚本路径和 MITM/证书；不要仅凭模块已添加就判断脚本已运行。
- 重置 Seeko 密钥后，要同步更新 Egern 模块中的密钥。若已有模块级同名 env，它优先于脚本内的设置。

## 开发与 App 同步

```sh
npm test
python3 scripts/check-seeko.py /path/to/seeko
```

本仓库是脚本/通用模块的发布源；App 的 `Tools/ProxyBridges/egern` 和内置 JS 是明确版本的副本。修改脚本时人工同步这些副本，跑一致性检查及 App 桥接测试后分别提交；检查工具只读，不自动覆盖任何工作树。

公开内容不含个人 YAML、配对密钥或录制数据。主机测试和公开下载核对不代替 Egern 真机刷新/暂存/拉取/ack 全链路验收；该真机验收仍待完成。具体许可尚未指定。

## 参考

- [Egern 模块](https://egernapp.com/zh-CN/docs/configuration/modules)
- [Egern 原生 JavaScript API](https://egernapp.com/docs/javascript-api/)
- [Egern URL Scheme](https://egernapp.com/zh-CN/docs/url-scheme/)
- [DualSubs YouTube](https://github.com/DualSubs/YouTube/releases/latest/download/DualSubs.YouTube.sgmodule)
- [BoxJS](https://raw.githubusercontent.com/chavyleung/scripts/master/box/rewrite/boxjs.rewrite.surge.sgmodule)
- [iRingo WeatherKit](https://github.com/NSRingo/WeatherKit/releases/latest/download/iRingo.WeatherKit.sgmodule)

后三项是用户提供的 Surge 格式分发参考，未复制其实现或声称相同脚本可直接跨运行时使用。
