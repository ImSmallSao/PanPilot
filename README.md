# PanPilot

个人 NAS 和 Linux 服务器上的百度网盘传输与备份控制台。基于 Flask 和 [BaiduPCS-Go](https://github.com/qjfoidnh/BaiduPCS-Go)，与百度官方无隶属关系。当前为 **v0.1.0 测试版**，适合单管理员、单网盘账号使用。

![PanPilot 控制台演示，使用虚构数据](preview.png)

## 功能

- 在浏览器中管理网盘文件、预览图片、搜索、还原回收站项目。
- 服务器上传、下载到指定目录、创建和重命名本地下载文件夹。
- 分享链接转存下载、离线下载、任务暂停与继续、刷新后恢复活动任务列表。
- 按小时、每天、每周日或 Cron 定时将服务器文件上传到网盘，记录执行结果。

## Docker 一键启动

准备 Linux AMD64 或 ARM64 主机、Docker Engine 和带有 `--wait` 的 Compose v2 或更新版本。解压源码，进入项目目录，用有 Docker 权限的普通账号执行以下命令。

```sh
sh start.sh
cat data/admin-password
```

打开 [本机控制台](http://127.0.0.1:8080/)，输入自动生成的管理员密码。第二步使用自己的百度网盘 BDUSS 和可选 STOKEN 连接。不要把凭据发给其他人。首次构建需要访问 Docker 镜像源、PyPI 和 GitHub Releases。构建时会校验 BaiduPCS-Go v4.0.1 压缩包的 SHA256。

在远程 NAS 上默认仅监听回环地址。在自己电脑上执行 `ssh -N -L 8080:127.0.0.1:8080 USER@NAS_HOST` 后访问本机控制台。替换 SSH 用户名和主机名。若使用 HTTPS 反向代理，请配置 `COOKIE_SECURE=1`。请勿直接将 HTTP 端口映射到公网。

### 配置挂载

首次启动前可将 `.env.example` 复制为 `.env` 并修改。没有配置时，脚本会使用当前用户的 UID 与 GID 生成配置。确保目录已存在，服务账号能够读写数据和下载目录，并能读取备份源。

| 主机目录 | 容器目录 | 用途 |
|---|---|---|
| `./data` | `/data` | 管理密码、网盘登录态、备份计划、日志和缓存，须单独保护 |
| `./files/downloads` | `/files/downloads` | 下载目标，可通过 DOWNLOAD_DIR 指定主机目录 |
| `./files/backup` | `/files/backup` | 只读备份源，可通过 BACKUP_DIR 指定主机目录 |

控制台使用容器内路径。不要挂载整个系统、家目录、Docker 套接字或包含敏感文件的目录。若无法新建文件夹，先检查宿主机目录所有者及 PUID、PGID。修改配置后再次运行 `sh start.sh`。停止服务使用 `docker compose down`，保留绑定挂载目录。

## Linux 原生运行

需要 Python 3.10+ 及 venv 模块。使用普通账号执行以下命令，服务在前台运行。

```sh
sh start.sh native
```

另开终端查看 `data/admin-password`。环境变量 `PANPILOT_HOST`、`PANPILOT_PORT` 默认使用 127.0.0.1 和 8080。原生方式不加载 Compose 的 .env。可用 `PANPILOT_DATA` 与 `PANPILOT_FILES` 指定两个独立的绝对路径。原生服务以操作系统账号权限运行，建议使用独立低权限账号。

## 升级和迁移

1. 等待正在进行的任务结束。停止旧服务，把数据目录备份到非公开位置。
2. 在新目录启动实例，用空的测试目录验证登录和小文件传输。
3. 通过挂载映射原下载目录和备份源。重新核对每个备份任务的路径、时区和执行时间。迁移期间不要让两个实例同时执行同一个计划。
4. 如需回退，先关停新实例，再恢复旧服务。不要覆盖原始文件或将旧令牌复制到代码目录。

## 限制与隐私

- 本地 UI 和网盘登录相互独立。退出控制台后仍保留网盘连接以便自动备份。断开网盘会影响自动任务。重置管理员密码时，先停止服务，将 `data/admin-password` 移到私密位置，再重新启动。
- 凭据保存在本机数据目录。登录时上游 CLI 使用进程参数传递凭据，避免在不可信的多用户主机上运行。不要公开日志、Cookie、配置文件或真实任务截图。
- 传输记录保存在内存。进程重启后无法恢复运行中的任务。暂停只适用于实际传输阶段。浏览器请求体限制 500 MiB，大文件建议从服务器上传。
- 备份为按计划上传，不提供版本快照、增量恢复或完整目录结构保证。请先用同名文件和子目录做恢复演练，保留另一份独立备份。
- 分享下载临时占用网盘空间，异常退出后可能需要手动清理。登录、速度和功能依赖上游工具与网盘服务。仅处理有权访问的内容。

## 开发与检查

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m unittest discover -s tests
node --check static/js/app.js
docker compose config --quiet
```

测试使用模拟网盘响应、临时目录和本地进程，无需网盘账号。仓库包含 GitHub Actions 测试与容器启动检查，不自动推送镜像。

## 许可证

[Apache-2.0](LICENSE)。上游 CLI 在构建或安装时下载，详见 [NOTICE](NOTICE)。
