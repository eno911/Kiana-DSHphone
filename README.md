# Kiana-DSHphone

一个 [DeepSeek Harness](https://github.com/DeepSeek-AI/DeepSeek-Harness)（DSH）插件，把桌面端的会话通过一组带鉴权的 HTTP 接口暴露给手机 App（DSHphone），实现在手机上看会话列表、读历史、发消息（由电脑执行）。

插件跑在 DSH 宿主进程内，直接调用 `ctx.sessionController` / `ctx.modelController` / `ctx.agentPresets`，对外只暴露固定的 JSON 接口。鉴权用一把落盘的长期「设备钥匙」——电脑重启、DSH 登录令牌轮换后，手机都不用重新配对。

## 功能

- 会话列表（含工作区分组、归档/置顶状态）
- 会话事件流（支持游标与增量拉取）
- 发消息（queue / steer 两种模式）、取消、新建会话
- agents / models / 目录列表
- 电脑地址与设备钥匙的配对页，以及二维码（手机 App 扫码自动填入）

## 这个项目的两个部件

| 部件 | 装在哪 | 从哪装 |
|---|---|---|
| **电脑插件**（本仓库） | 运行 DSH 桌面版的电脑 | 下方「安装」章节 |
| **手机 App（DSHphone）** | HarmonyOS NEXT 手机 | **华为应用市场**搜索 `DSHphone` 安装 |

必须两端都装好才能用：电脑插件负责把会话通过带鉴权的接口暴露出来，手机 App 负责查看和发送。鸿蒙 NEXT 不支持直接安装第三方 HAP 文件，网上下载的 `.hap` 装不上，请走应用市场。

## 手机 App 安装

1. 打开手机上的**华为应用市场**。
2. 搜索 `DSHphone`，找到发布者 `李宇鹏`。
3. 点安装，打开后按下面的「配对」步骤连接电脑。

需要开发者自己编译的话，源码工程在 `G:/DevEcoStudioProjects/DSHphone`（本地路径，不随本仓库发布），用 DevEco Studio 打开后自行签名安装。

## 安装（电脑插件）

需要 Node.js >= 20 和一套正在运行的 DSH 桌面版。

**方式一（推荐）：DSH 插件界面一键安装**

打开 DSH → 设置 → 插件 → 右上角「添加插件」，在输入框中填入本仓库地址：

```
https://github.com/eno911/Kiana-DSHphone
```

安装源保持默认的「中国大陆镜像源」即可。点击「安装」，DSH 会自动下载仓库、安装依赖（`qrcode`）并把插件加入加载列表。装完重启 DSH 桌面版。

> 也可以填 `github:eno911/Kiana-DSHphone` 或 `eno911/Kiana-DSHphone`，效果相同。

**方式二：命令行安装**

在 DSH 的 profile 目录中执行：

```bash
cd <你的 DSH profile 目录>
npm install github:eno911/Kiana-DSHphone
```

Windows 示例：

```bash
cd %USERPROFILE%\.dsh\profiles\desktop
npm install github:eno911/Kiana-DSHphone
```

插件默认监听 `0.0.0.0:8788`。

**方式三：link 到本地源码（开发用）**

```bash
cd %USERPROFILE%\.dsh\profiles\desktop
npm install "C:\path\to\Kiana-DSHphone"
```

确认 `package.json` 的 `dependencies` 与 `dsh.profile.bundles` 里都有 `kiana-dshphone`。

## 配对

在 DSH 设置页找到 **Kiana-DSHphone** 卡片，里面有电脑地址、端口、设备钥匙和二维码。手机 App 点「扫一扫」即可一次填入全部连接信息；也可以手动复制填写。

如果设置页看不到这张卡片，在电脑浏览器打开：

```
http://127.0.0.1:8788/m/pair
```

该页面仅本机可访问，同样显示地址与钥匙。

连接规则：App 先试局域网地址，连不上自动切到内网穿透地址（如 EasyTier 虚拟 IP）。

## 配置项

在 profile 的插件配置里可以覆盖：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用 |
| `host` | `0.0.0.0` | 监听地址 |
| `port` | `8788` | 监听端口 |
| `keyFile` | `~/.dsh/dsh-mobile/device-key` | 设备钥匙文件；沿用旧目录名是为了兼容已配对设备 |
| `tunnelHost` | 空 | 穿透地址，用于配对页展示/二维码 |

## HTTP 接口

除 `/m/pair`（仅本机）外，均需 `X-Dsh-Key` 请求头或 `?key=` 查询参数。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/m/ping` | 连通性与版本 |
| GET | `/m/sessions` | 会话列表、工作区、归档/置顶 |
| POST | `/m/sessions` | 新建会话 |
| GET | `/m/sessions/:id/events` | 事件流，支持 `maxMessages` / `beforeSeq` / `throughSeq` |
| POST | `/m/sessions/:id/prompt` | 发消息，`{ text, mode: 'queue' \| 'steer' }` |
| POST | `/m/sessions/:id/cancel` | 取消 |
| GET | `/m/state?id=` | 会话状态 |
| GET | `/m/agents` | 代理预设 |
| GET | `/m/models` | 模型目录 |
| GET | `/m/dirs?path=` | 目录列表 |
| GET | `/m/pair` | 仅本机，显示地址与钥匙 |
| GET | `/kiana-dshphone/pair` | DSH 本机 Web 页面同源接口，返回配对信息与二维码 SVG |

## 安全提示

- **设备钥匙等同于电脑上 DSH 的控制权**，不要发给别人，也不要公开含钥匙的二维码截图。
- 插件默认监听 `0.0.0.0`，建议在防火墙里把 `8788` 限制为只允许你的局域网段和 VPN 网段访问。
- 配对的二维码包含钥匙，只给自己手机扫。

## 测试

```bash
node test/smoke.mjs
```

用假 ctx 启动插件，验证路由、鉴权与参数映射，不接触真实 DSH。测试钥匙在运行时临时生成、结束即删。

## 隐私政策与用户协议

- [隐私政策](https://eno911.github.io/Kiana-DSHphone/privacy.html)
- [用户协议](https://eno911.github.io/Kiana-DSHphone/terms.html)

## 许可证

MIT © 2026 Kiana
