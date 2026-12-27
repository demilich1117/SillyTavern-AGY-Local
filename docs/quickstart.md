# AGY Local 图文指南

让 SillyTavern（酒馆）用你登录的 Google Antigravity CLI（AGY）回复消息。第一次只要装好插件、绑定连接、收到一条回复，就可以开始聊天了。

**[下载 AGY-Local-1.6.2.zip](https://github.com/demilich1117/SillyTavern-AGY-Local/releases/download/v1.6.2/AGY-Local-1.6.2.zip)** · [Windows 一键安装](#windows-一键安装) · [Linux 手动安装（实验性支持）](#linux-手动安装) · [已装好，直接连接](#连接并发送第一条消息) · [排查问题](#排查问题)

## 开始前

- 在**同一台电脑**上运行酒馆、AGY 和浏览器。先用酒馆默认用户 `default-user` 打开一次酒馆，保存原有连接档案。需要 Node.js 22 或更高版本。
- 准备一个能使用 AGY 的 Google 账号。无需在酒馆填 API 密钥，也可以先不装 KOK。**生成时会把酒馆选入本轮的设定、历史和输入发给 Google，并使用账号额度。**
- 下载上面的 ZIP，**完整解压到酒馆目录以外**。插件有前端和服务端两部分，只点酒馆里的「安装扩展程序」会缺少服务端。[启用服务端插件](https://docs.sillytavern.app/for-contributors/server-plugins/)前，请确认酒馆 `plugins` 目录中的其他插件都可信。

![左边是解压后的安装包，右边是原有酒馆。Windows 双击一键安装并选择 Start.bat，Linux 合并两个目录后修改配置](quickstart/folders.svg)

## Windows 一键安装

1. 在解压后的文件夹中双击 **一键安装.cmd**。弹窗出现后，选平时启动酒馆的 **Start.bat**。没出现选择窗口时，也可以把酒馆文件夹拖到 `一键安装.cmd` 上。
2. 核对窗口中的酒馆目录，等聊天和辅助任务结束，按提示确认。

| 窗口提示 | 怎么做 |
| --- | --- |
| 未检测到运行中的酒馆 | 按回车安装。完成后双击 `Start.bat`。 |
| 输入 A 或 M | 输入 **A** 再按回车，安装器会尝试关闭、更新并重启所选酒馆。想自己关就选 **M**。 |
| 请先自行关闭酒馆 | 回到酒馆启动窗口按 `Ctrl+C`，确认服务停止后，回安装器输入 **C**。只关网页仍会运行。 |

3. 缺少 AGY 时，安装器会从 Google 下载。首次登录请在浏览器完成授权。看到「酒馆已重启」就回原网页，无需再开一个启动窗口。

**[下一步，打开扩展并连接](#连接并发送第一条消息)**

## Linux 手动安装

**Linux 目前为实验性支持。** x64 已通过离线测试，官方 CLI 能启动并返回登录提示，登录后的真实生成仍待验证。

建议使用 Debian、Ubuntu 等 glibc 系统。[官方 CLI 安装脚本](https://antigravity.google/cli/install.sh)不支持 Alpine 默认的 musl 环境。以下步骤按[酒馆原生安装](https://docs.sillytavern.app/installation/linuxmacos/)和默认配置编写，无需运行 `.cmd`。

**1. 检查登录。** 用平时启动酒馆的系统用户，按 [Google 官方 CLI 指南](https://antigravity.google/docs/getting-started/?tab=cli)安装命令行版。新开终端，逐行运行。

```bash
node --version
agy --version
agy login --status
```

前两行应显示版本号。若采用默认安装位置却找不到 `agy`，在这个终端运行 `export PATH="$HOME/.local/bin:$PATH"` 后重试。若尚未登录，运行 `agy login`，按提示授权，再查一次状态。

**2. 复制插件。** 停止酒馆。在解压后能看到 `plugins` 和 `public` 的文件夹里打开终端。把第一行改成自己的酒馆根目录，再一起运行。也可以用文件管理器把这两个文件夹复制到酒馆目录，选择**合并**，保留原有文件。

```bash
ST="$HOME/SillyTavern"
test -f "$ST/server.js" && test -f "$ST/config.yaml" &&
  cp -R plugins public "$ST/"
```

复制后在酒馆目录检查下面两处。若文件不存在，先核对 `ST` 路径、酒馆是否启动过一次及终端所在的目录。

```text
plugins/agy-local/index.mjs
public/scripts/extensions/third-party/agy-local/manifest.json
```

**3. 开启服务端插件。** 用文本编辑器打开酒馆根目录里的 `config.yaml`，找到 `enableServerPlugins`，把这一行改成下面这样并保存。保留其他设置。

```yaml
enableServerPlugins: true
```

回到刚才的终端，启动酒馆。

```bash
cd "$ST" && bash start.sh
```

## 连接并发送第一条消息

在本机打开酒馆，默认地址是 `http://127.0.0.1:8000`。改过端口就用自己的端口。按 **Ctrl+F5** 强制刷新。下图来自酒馆 1.19.1 的独立测试环境，模型、额度和回复都是模拟示例，金色框标出点击位置。

### 1. 打开扩展程序

点顶部的**三个方块**，展开 **AGY 本机对话 · ACP**。如果扩展很多，向下滚动找它。底下的「扩展 API」留空即可。

![酒馆顶栏的三个方块是扩展程序入口，展开右列的 AGY 本机对话 · ACP](quickstart/extensions.png)

### 2. 点「一键创建并绑定」

初次使用保留 **AGY 本机** 和 **AGY 默认模型**。等右上角出现绿色的「已连接」。已有档案时，按钮可能显示「切换到 AGY」或「重新连接」。

| 第一次连接 | 连接成功 |
| --- | --- |
| ![点击一键创建并绑定](quickstart/bind.png) | ![右上角出现已连接，下方显示可用模型数](quickstart/connected.png) |

### 3. 找个角色发一句话

收起扩展，打开任意角色，在底部输入「你好，能看到这条消息吗？」，点右侧的**纸飞机**。请在聊天里测试，酒馆 API 面板的「测试消息」会被拦截。

![在角色聊天的底部输入框写好消息，点击最右侧的纸飞机](quickstart/send.png)

看到玩家消息下方多了一条角色回复，就完成了。回复内容可以和示例不同。

![测试用户发出问题后，角色在下一条回复中确认收到](quickstart/reply.png)

## 聊通之后

**看额度。** 回到 AGY 面板，点「查询」。图中蓝条的 **92%** 是示例账号在 5 小时周期内的剩余额度。圆环的 **96%** 是本地重建上下文时还空着的空间。首次发送显示「全量」、缓存读取为 0 都很常见。

![蓝条表示账号剩余额度，圆环表示插件重发上下文时的可用空间](quickstart/usage.png)

**给填表或总结单独选模型。** 只聊天可以跳过。展开「辅助模型」，点「启用推荐模型并建档」。再到填表插件选 **AGY · 填表**，总结插件选 **AGY · 总结**。主聊天继续用 **AGY 本机**。如果缺少推荐型号，从列表选一个可用模型，再点「创建或同步辅助档案」。

| 启用前 | 建档后 |
| --- | --- |
| ![在辅助模型中点击启用推荐模型并建档](quickstart/aux-start.png) | ![填表、小剧场和总结已设置模型，其他任务仍关闭](quickstart/aux-ready.png) |

**切回原连接。** 点面板里的「切回」，或在酒馆的 API 连接里选回之前保存的档案。刷新页面会丢失没保存的临时连接。

## 排查问题

| 看到的情况 | 先做这一步 |
| --- | --- |
| 扩展里没有 AGY | 核对上文的 `manifest.json` 是否在酒馆目录下，按 `Ctrl+F5`。 |
| 有面板，连接报 404 | 核对 `plugins/agy-local/index.mjs` 和 `enableServerPlugins: true`，重启酒馆服务。 |
| 找不到 AGY 或需要登录 | 用启动酒馆的系统用户检查 `agy --version` 和 `agy login --status`。只登录桌面应用可能还不够。 |
| Linux 终端能用，酒馆找不到 | 在同一终端先运行 `export AGY_LOCAL_EXECUTABLE="$HOME/.local/bin/agy"`，再启动酒馆。自定义安装要改成实际可执行文件的绝对路径。 |
| 仅允许本机默认用户 | 在运行酒馆的电脑上用 `127.0.0.1` 或 `localhost` 打开，使用 `default-user`。远程域名、反向代理和手机直连不适用。 |
| 已连接却没有回复 | 在角色聊天里手动发纯文字。如果仍失败，检查登录、模型权限和剩余额度。 |

**更新或卸载**　更新前等当前任务结束，按对应系统的安装步骤同时更新前后端。卸载时先切回原连接，停掉酒馆，只移除上述两处名为 `agy-local` 的子目录，保留 `plugins`、`public` 和用户数据，再启动酒馆。

更多设置见 [项目说明](https://github.com/demilich1117/SillyTavern-AGY-Local#详细用法)。求助时优先用「主聊天缓存 → 复制诊断」，避免公开原始聊天、登录信息和 CLI 日志。
