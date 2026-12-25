# 第三方组件与数据

[MIT 许可](LICENSE)适用于本仓库作者贡献的代码。直播、弹幕、队标、游戏图案、赛事品牌及第三方软件的权利归各自权利人。项目与游戏、直播平台和赛事方没有官方隶属关系。

## 运行时

- 启动器按系统选择 [Node.js](https://nodejs.org/dist/v26.15.1/) 和 [Astral 发布的独立 CPython](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215)。Windows 启动脚本使用[系统的 tar 命令](https://learn.microsoft.com/en-us/windows/tar/)。
- [PyAV](https://pypi.org/project/av/19.1.0/)、[NumPy](https://pypi.org/project/numpy/2.5.5/) 和 [OpenCV headless](https://pypi.org/project/opencv-python-headless/5.1.0.95/) 在首次启动时由本机下载。版本、网址与校验值见 [runtime-lock.json](scripts/runtime-lock.json)。这些运行时及其随附库按各自条款分发。启动包未附带这些二进制文件。
- 网页和本机服务使用 React、Lucide、mpegts.js、hls.js、Express、ws、qrcode 等。准确版本见 [package-lock.json](https://github.com/EchenQ928/bili-multiview/blob/v1.0.1/package-lock.json)。发布包的 `app/THIRD_PARTY.txt` 收录随附组件的许可证和声明。网页依赖已打包压缩。

## 数据来源

- [哔哩哔哩赛事](https://www.bilibili.com/match/home/)的公开[赛程](https://api.bilibili.com/x/esports/component/contests/link?sid=841&ps=50)和[队伍信息](https://api.bilibili.com/x/esports/component/season/teams?sid=841)用于赛程卡片。队标按需从哔哩哔哩图片服务下载。
- 观赛台在本机读取公开直播间状态及可播放的直播。哀酱的备用来源是[主播抖音公开页](https://live.douyin.com/aijiang825)。可用性取决于平台和账号当时提供的内容。
- 识图所需英雄和技能参考图从 [Valorant-API](https://valorant-api.com/) 获取，图像归其权利人所有。仓库中的识别数据是局部特征、数值模板与位置参数。预览图采用项目绘制的备用队徽。
- 本项目为非官方观赛工具。请遵守直播平台、赛事及内容权利人的使用条件。代码许可不授予转播或再分发第三方内容的权利。
