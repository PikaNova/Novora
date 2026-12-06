# 暂存目录清理契约

安装器把 payload 先写入 `{app}\.novora-staging\<版本>`。部署前后不会递归删除这个目录，而是先在同一卷内把它快速重命名为：

```text
.cleanup-<版本>-<32 位小写 GUID>
```

这样安装器可以尽快释放原路径，随后由 `NovoraMaintenance.exe` 启动受控的 `install-runner.ps1 -CleanupOnly` 进程在后台清理。维护宿主持有统一维护互斥并消费结构化进度；后台 runner 不继承安装器 UI 的 `NOVORA_PROGRESS_FILE`，因此安装窗口关闭后不会继续写入过期的进度文件。

## 安全边界

- 只允许处理 `{app}\.novora-staging` 的直接子目录。
- 清理进程必须带 `-TargetVersion`，残留目录名也必须匹配该版本；其他版本和非受控名称会保留。
- 暂存父目录、待重命名目录和待清理目录遇到重解析点时拒绝操作，不跟随到用户目录。
- 重命名使用同卷 `Directory.Move`，目标路径被文件占用或移动失败时保留原目录并返回失败。
- 后台进程无法启动时，runner 立即执行同步清理；同步清理也失败时保留残留并向安装器报告错误。
- 清理失败不会删除用户目录或改变恢复 journal；下一次同版本安装会再次扫描受控残留并重试。

## Inno 调用顺序

1. `PrepareToInstall` 只提取维护宿主和脚本，并为本次安装生成隔离暂存目录；它不持有维护锁，也不执行服务或数据库操作。
2. Inno 将本次 payload 写入新的版本目录并执行校验、部署和恢复流程。
3. 提交成功后由维护宿主调用 `-QuarantineStagingOnly -CurrentStagingOnly`，只隔离本次目录，避免重复排队。
4. 如果安装中断，`DeinitializeSetup` 最多再尝试一次本次清理，并保留失败残留供下次安装处理。

Inno 只启动并等待 `NovoraMaintenance.exe` 的退出码；完整安装由一次 `-FullInstall` 事务完成，维护宿主负责取得互斥、调用 prepare/deploy/install/recovery、维护窗口、心跳、超时进程树终止和失败恢复提示。静默模式仍使用相同的 runner、维护锁、退出码和恢复路径；后台清理不阻塞安装器主窗口。

## 专属回归覆盖

`smoke-install-runner.ps1` 中的隔离夹具覆盖：

- 同版本目录被隔离且最终清理；
- 用户目录哨兵文件保持不变；
- 其他版本和非法命名的残留不被删除；
- 目标路径被文件占用时保留原路径并返回失败。

本轮按交接要求未运行测试、Inno 编译或真实安装。
