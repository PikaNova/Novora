# NovoraMaintenance.exe

`NovoraMaintenance.exe` 是已有安装升级、修复和卸载的维护窗口及等待宿主。首次安装不启动维护宿主：Inno 在后台做新装预检，随后直接复制文件并创建快捷方式；数据库、服务和健康检查只由用户启动的初始化向导负责。

完整安装和完整更新启动 runner 前，共用 `Novora.Update.EnvironmentPreflight` 执行只读环境预检。它检查显式安装/数据目录、恢复状态、Novora 服务指向、已知旧 Novora 目录、PostgreSQL `PG_VERSION`、新装目标端口，并从 Windows 服务、卸载注册项、PATH 和进程中识别外部 PostgreSQL/Node。预检不递归搜索磁盘，不停止进程、不修改 PATH、不卸载或删除外部组件；外部运行时只写为 warning。发现未完成恢复、服务所有权冲突或新装端口冲突时阻止维护 runner 启动，并把 JSONL 结果写入 `DataRoot\logs\maintenance-preflight.jsonl`。同一引擎供应用更新使用；客户端更新只检查客户端 journal 和桌面进程，不检查或触碰 PostgreSQL/Node。

宿主行为：

- 复用 `Global\\Novora.DatabaseMaintenance` 互斥；Inno 已持有锁时显式传入 `--lock-already-held`，直接启动宿主时由宿主取得锁。
- 每 500ms 刷新 UI，runner 通过 `NOVORA_PROGRESS_FILE` 原子写入结构化事件；阶段没有确定总量时显示 marquee。
- 显示阶段、相对路径、文件数/字节数、阶段耗时和脚本给出的超时上限。备份阶段显示 `.partial` 文件当前大小，部署阶段显示文件和字节进度。
- 健康检查事件包含尝试次数、剩余等待时间和最后响应；超过 3 秒没有新事件时显示“维护进程仍在运行”的心跳提示。
- 超过维护总上限时结束整个 runner 进程树，保留现有 journal、保护备份和恢复快照，并写入 `DataRoot\\logs\\maintenance.log`。
- 失败后 Runner 保持原进程、步骤编号和维护锁，等待宿主发送 `retry` 或 `exit` 控制信号；“重试当前步骤”不会重新执行已完成步骤。重试许可由 Runner 的当前步骤白名单决定，并在失败时检查恢复标记；升级准备、文件部署、恢复、卸载和基础安装失败均不开放重试。静默模式不等待人工信号并返回原步骤退出码。

已有安装升级和修复由 Inno 先暂存 payload，再隐藏 Inno 向导并显示 WPF Maintenance；Maintenance 等待 runner 处理事务并返回退出码后，Inno 恢复显示最终状态。升级/修复成功后的暂存清理期间 Inno 再次隐藏，避免清理宿主与安装向导同时争夺前台。首次安装直接由 Inno 部署，不进入此维护状态机。交互新装的隐藏 handoff 等待 Setup 进程退出后才启动普通用户初始化；无法打开或等待 Setup 进程句柄时失败关闭，不启动初始化。静默新装不自动打开初始化。整目录原子切换不在本轮范围内。

若 runner 已退出但仍有受管子进程，Maintenance 最多等待 10 秒，然后尝试结束残留进程树并以失败状态返回；结束失败时显示残留进程数量和恢复提示，不把该事务报告为成功。

## 显式修复入口

管理员可在已安装的 Windows 环境运行匹配版本的 `Novora-Setup-<version>.exe /NOVORAREPAIR`。Inno 仅将完整 payload 暂存，再由唯一维护宿主取得互斥并调用 `install-runner.ps1 -RepairOnly`；它按 payload manifest 恢复受管非 PostgreSQL 程序文件，并修复 Novora 服务注册，不启动/停止 Novora 或 PostgreSQL。ProgramData 的数据库、配置、日志和备份不写入修复路径。失败保留 `config\windows-install-repair.json` 与 `install-recovery\repair-files`，维护窗口提供经 Maintenance 宿主运行的 `-RepairOnly -Rollback` 命令回到修复前状态；终态清理中断可安全重试。

专属回归脚本为 `smoke-maintenance-host.ps1`，需要已发布的 `NovoraMaintenance.exe`；本轮未执行该脚本。
