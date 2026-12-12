function backupDirectory(directory: string) {
  return directory || '仓库根目录';
}

export function buildBackupRecoveryGuide(directory: string, source: 'github' | 'email') {
  const folder = backupDirectory(directory);
  const sourceSteps =
    source === 'github'
      ? [
          '在 Novora 的“设置 → 数据与维护 → 全量备份与恢复”中打开 GitHub 备份，刷新备份历史，选择目标提交并点击“校验并预览”。',
          '如果当前实例无法访问 GitHub，也可以从同一提交下载 `.novora-backup.enc` 和对应的 `.sha256` 文件，再按邮件附件方式导入。',
        ]
      : [
          '从本邮件保存 `.novora-backup.enc` 和对应的 `.novora-backup.enc.sha256` 两个附件，不要只保存其中一个。',
          '在 Novora 的“设置 → 数据与维护 → 全量备份与恢复”中选择这两个文件，先校验并预览。',
        ];

  return [
    '# Novora 数据备份恢复说明',
    '',
    '此备份包含学校业务数据和管理员账号信息，备份正文已使用 AES-256-GCM 加密。只有备份文件、对应校验文件和恢复密钥文件同时可用时，才能完成恢复。',
    '',
    '## 目录和文件',
    '',
    `- 说明文件：${folder === '仓库根目录' ? 'README.md' : `${folder}/README.md`}`,
    `- 备份文件：${folder === '仓库根目录' ? 'YYYY/MM/' : `${folder}/YYYY/MM/`}novora-backup-*.novora-backup.enc`,
    '- 校验文件：与备份文件同名并追加 `.sha256`，必须和备份文件来自同一封邮件或同一个 GitHub 提交。',
    '- 恢复密钥文件：`novora-backup-recovery-key.json` 或 `novora-backup-recovery-keys.json`，不要上传到 GitHub 或和备份放在同一位置。',
    '',
    '## 恢复流程',
    '',
    '1. 准备目标 Novora 实例，并确认当前账号是具有全校范围权限的超级管理员。',
    '2. 在“备份加密密钥”区域导入创建该备份时保存的恢复密钥文件。密钥文件应保存在服务器和数据库之外的安全位置；如果原部署仍可用，可先导出全部恢复密钥。',
    ...sourceSteps.map((step, index) => `${index + 3}. ${step}`),
    '5. 检查预览内容，确认创建时间、管理员和数据数量正确。恢复会覆盖当前学校数据，确认前请确保已经保存当前实例需要保留的数据。',
    '6. 输入当前目标实例的超级管理员密码，在确认框输入 `RESTORE`，然后确认恢复。系统会先生成恢复前保护备份，再执行数据库替换。',
    '7. 恢复成功后，使用备份中的超级管理员账号重新登录。旧会话会失效，未使用的设备配对码需要重新生成。',
    '',
    '## 安全注意事项',
    '',
    '- GitHub 备份仓库必须保持 Private；不要公开备份文件、访问令牌或恢复密钥。',
    '- `.sha256` 只用于校验文件完整性，不是解密密钥，也不能替代恢复密钥。',
    '- 如果恢复密钥文件丢失，Novora 无法解密对应的 GitHub 或邮件备份。',
    '',
  ].join('\n');
}
