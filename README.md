# 分日投稿助手（bili-daily-uploader）

把主播们的直播录像按**日期 + 主播**自动分组（**一个主播一天一个模板**，同一天的不同主播互不混在一起），上传前逐个视频检查时间戳，
提前找出会被 B 站拒绝（错误码 21588“该视频内部存在时间戳跳变”）的视频并指出**是哪个文件、第几分几秒**，支持一键修复；
另外带**文件夹监控**：录播软件写完的新录像自动检测、修复、投稿。

同一个核心，两种用法：

- **桌面软件**（Windows，主力）：`dist/分日投稿助手/分日投稿助手.exe`，双击即用。
- **容器版**（NAS / Docker）：在浏览器里使用，处理 NAS 上的录像。

使用方法见 [`docs/使用说明.txt`](docs/使用说明.txt)（桌面版）和 [`docs/容器版使用说明.txt`](docs/容器版使用说明.txt)，
第三方组件与许可见 [`docs/第三方组件说明.txt`](docs/第三方组件说明.txt)。

## 界面预览

![主界面](<docs/截图-主界面.png>)

![文件夹监控](<docs/截图-文件夹监控.png>)

![网页版（容器版）](<docs/截图-网页版（容器版）.png>)

![访问密码登录](<docs/截图-访问密码登录.png>)

## 目录结构

```
main/
  main.js         Electron 主进程：窗口、IPC、登录信息加密（safeStorage）、便携模式
  web.js          网页 / 容器模式：HTTP 服务（监听地址、访问密码、服务端文件夹浏览、优雅退出）
  webauth.js      访问密码与登录令牌（网页 / 容器模式）
  core.js         核心：状态、按“日期 + 主播”分组、模板渲染、检测/修复/上传队列、旧数据升级、监控入口（与界面传输方式无关）
  monitor.js      文件夹监控（轮询 + 文件大小稳定判断 + 定时开始 + 自动检测/修复/投稿）
  media/          ffmpeg 定位、探测、逐包时间戳分析、FLV 无损修复、重新压制
  bilibili/       B 站接口：HTTP 客户端、扫码登录、分片上传、稿件提交、21588 解析
preload/          contextBridge，只暴露 invoke / onEvent / pathForFile
renderer/         界面（Vue 3 全局构建，无打包步骤）：app.js、index.html、styles.css、bridge-web.js
shared/           日期解析、模板占位符渲染（主进程与测试共用）
bin/              ffmpeg.exe、ffprobe.exe（桌面版用的 Windows 版，FFmpeg 6.0）
assets/           应用图标（由 tools/make-icon.js 生成）
container/        Dockerfile、entrypoint.sh、docker-compose.yml（容器版）
tools/            make-icon.js、package.js（桌面版打包）、container-build.js（容器版组装）、zip.js
tests/            node --test 自动化测试（含模拟 B 站服务器）
docs/             使用说明、容器版使用说明、第三方组件说明、界面截图
```

## 从源码运行

环境：Windows x64、Node.js 22 或更高。

```bash
npm install                 # Electron 下载慢时可先执行：set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm start                   # 启动桌面软件
npm run web                 # 或者：在浏览器里预览界面（http://127.0.0.1:17821，只监听本机，不需要密码）
```

网页 / 容器模式的环境变量（`npm run web` 和容器通用）：

| 变量 | 说明 |
| --- | --- |
| `BILI_DAILY_HOST` | 监听地址，默认 `127.0.0.1`；容器里是 `0.0.0.0` |
| `BILI_DAILY_PORT` | 端口，默认 `17821` |
| `BILI_DAILY_DATA` | 数据目录（登录信息、设置、日志）；容器里是 `/data` |
| `BILI_DAILY_PASSWORD` | 访问密码。监听非本机地址而又没设置时，首次启动自动生成并打印到日志 |
| `PUID` / `PGID` | 仅容器：以指定用户运行（入口脚本用 su-exec / setpriv 降权，并自动把数据目录改成属于该用户） |
| `TZ` | 仅容器：时区，默认 `Asia/Shanghai` |

## 测试

```bash
npm test                    # 94 项：日期解析、模板、时间戳检测/无损修复、核心流程（含模拟 B 站）、文件夹监控、
                            #       多主播同一天分开、旧数据升级、启动恢复、多账号、批量重命名、单日投稿开关、全自动流程、
                            #       新档案默认仅自己可见、删完条目自动删档案、状态事件、访问密码、网页服务（鉴权、文件夹浏览）、界面模板与方法的静态核对
npm run smoke               # Electron 冒烟测试：界面启动并逐个打开弹窗，再把“排队中 / 上传中 / 投稿成功 / 失败”
                            #       几种状态各渲染一遍（不联网），确认没有渲染错误、界面没有白屏
```

核心流程和文件夹监控的测试使用 `tests/helpers/mockbili.js` 模拟 B 站的预上传、分片上传和提交接口，
不需要真实账号。**真实账号的登录、上传、投稿没有在开发过程中实测过**（开发环境没有可用的 B 站账号）。

容器版还有 43 项集成测试（需先启动 Docker 并构建好镜像，会在真实容器里走完整投稿流程、鉴权、挂载与降权场景）：

```bash
node tests/container-itest.js . bili-daily:1.1.3
```

## 打包

```bash
npm run icon                # 重新生成 assets/icon.ico（改了图标配色或形状后执行）
npm run package             # 桌面版：dist/分日投稿助手/（便携文件夹）+ dist/分日投稿助手-v版本-win64-x64.zip
                            #   同时生成容器版：dist/分日投稿助手-容器版/ + 同名 zip
npm run package:container   # 只组装容器版
# 导出可直接 docker load 的镜像文件（x86_64，约 116 MB）：
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  --output "type=docker,name=bili-daily:1.1.3,dest=dist/分日投稿助手-容器版-v1.1.3-image.tar" "dist/分日投稿助手-容器版"
```

桌面版不使用 asar，`bin/` 下的 ffmpeg、ffprobe 和无损修复的工作线程都是普通文件。
打包后的 exe 可以用 `分日投稿助手.exe --smoke-test` 做冒烟测试（可选 `--smoke-media=<视频>` 实测检测、
`--smoke-shot=<目录>` 截图）。

## 容器版（NAS / Docker）

`dist/分日投稿助手-容器版/` 里有 `Dockerfile`、`docker-compose.yml`、`entrypoint.sh` 和 `app/`（软件代码 + 运行时依赖，
不含 Windows 版 ffmpeg）。镜像基于 `node:22-alpine`，ffmpeg 用 Alpine 自带的（含 libx264），约 450 MB，x86_64 和 ARM 都能构建。

```bash
# 在 dist/分日投稿助手-容器版/ 里（先按需修改 docker-compose.yml 的挂载路径和访问密码）
docker compose up -d --build
# 国内网络拉不动 Alpine 软件源时：
docker compose build --build-arg APK_MIRROR=https://mirrors.aliyun.com/alpine && docker compose up -d
# 不想构建：导入导出好的镜像文件后直接启动（仅 x86_64；文件在 dist/分日投稿助手-容器版-v1.1.3-image.tar）：
docker load -i 分日投稿助手-容器版-v1.1.3-image.tar && docker compose up -d
```

浏览器打开 `http://NAS的IP:17821`，输入访问密码。要点：

- 监听 `0.0.0.0` 时必须有访问密码：设置了 `BILI_DAILY_PASSWORD` 就是它，否则首次启动自动生成并打印在 `docker logs` 里，
  登录后可在“设置”里修改。令牌 30 天有效，容器重启后不用重新登录。
- 浏览器里拿不到用户电脑上的路径，所以导入用“选择文件夹”在**服务端**浏览（`fs:listDir`），或粘贴容器里的路径。
- `docker stop` 时软件会停监控、中止进行中的任务并保存状态（退出码 0）。
- 数据（登录信息、设置、上传历史、日志）在挂载的 `/data`；登录信息在容器里是明文保存的。

## 设计要点

- **分组（一个主播一天一个模板）**：先定日期（文件名里的日期 → 上一级文件夹名 → 文件创建时间，支持“日切”），
  再定主播（文件名里日期前面的主播名 → 所在文件夹名，同名档案复用、没有就自动新建）。模板的键是“日期@主播档案”，
  同一天的不同主播各自一个模板、各自投稿；移动视频、更换档案、按文件名重新识别都会按这个规则合并或拆开。
  顶部“主播档案”下拉列表里每个主播后面有删除键，可直接删除档案（还在用它的日期改到剩下的第一个档案；
  只剩一个档案而列表里还有日期时不能删，列表里没有日期时最后一个也能删，下次导入会自动新建）。
  v1.0 的数据（只按日期分组）启动时自动升级：并在一起的一天按主播拆开，旧文件留备份（`state.json.v1.bak`）。
- **投稿信息**：标题/简介/标签等可在某一天的某个主播上单独覆盖；右侧“更多选项”里还能单独设置禁止转载、仅自己可见、关闭评论/弹幕和定时发布，随时恢复跟随主播档案。设置里的「新主播档案默认仅自己可见」只影响以后新建的档案（拖入新主播、按文件名识别新建等），已有档案和单日覆盖不受影响。
- **全自动流程**：设置里可一键开启「导入 → 自动检测 → 自动修复 → 自动上传」，也可单独勾选其中几步；想自动把新录像加入列表，用文件夹监控（可自定义目录、间隔、过滤、定时开始）。
- **时间戳检测**（`main/media/analyze.js`）：逐包检查每一路的 pts/dts，往回跳一律算问题，
  相邻间隔超过阈值（默认 500 ms）算跳变；另外提示音画不同步、文件没写完、奇数分辨率等。
  时间戳读取优先走原生快速路径（`main/media/nativescan.js`）：FLV 直接顺序扫 Tag 头（速度≈磁盘读取），
  MP4/MOV 只解析头部的 moov 索引表（stts/ctts/stss，不读音视频数据）；其它格式或解析失败时回退
  `ffprobe -show_entries packet=...` 逐包读取。几小时的录像通常几秒到十几秒即可完成检测。
- **无损修复**（`main/media/flvfix.js`）：单次顺序扫描 FLV，改写每个 tag 的时间戳并同步改写 onMetaData 里的时长
  （AMF0 数值原地改写），不重新编码，几秒完成；修不好再**重新压制**成 CFR 的 MP4（优先显卡编码器）。
- **21588**：B 站在提交稿件时返回的 `bvc_check` 只有分 P 序号；软件把它对应到具体文件并标红。
- **文件夹监控**：等文件大小连续 N+1 次检测不变才加入；加入后文件又变大则等稳定后重新检测；连续 N 次没有新文件后结束并投稿
  （单稿件：每个主播每天的视频合并多 P；多稿件：每个视频单独投稿）。支持定时开始、只处理新增文件、正则过滤、随软件启动。
- **启动恢复**：上次退出（或崩溃）时没做完的检测 / 修复 / 上传不会再卡在“进行中”：启动时恢复成待处理，
  全自动开着时接着检测和修复；上传不自动续传（可能已经提交成功，交给用户确认后重传）。
- **两种界面传输**：Electron 下走 IPC，网页 / 容器下走 HTTP（`main/web.js`），核心代码不变。
  网页模式的接口统一要求访问令牌（`Authorization: Bearer …`），静态页面和健康检查接口除外。

## 与 biliup-app-new 的关系

这是全新编写的软件，没有使用原项目的代码。B 站登录、上传、投稿的流程参考了开源项目
biliup-rs / biliup-app-new 的实现；原项目的“文件夹监控（FloderWatch）”在这里对应“文件夹监控”功能，
参数一一保留（检测间隔、稳定检测次数、连续无新文件次数、包含子文件夹、最小文件大小、正则过滤、
单稿件/多稿件、定时开始、随软件启动），并增加了“只处理新增文件”“发现问题自动修复”“文件写完才上传”。
