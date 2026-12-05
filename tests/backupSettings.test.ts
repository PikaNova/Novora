import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import InlineSelect from '../src/components/InlineSelect.js';

Object.assign(globalThis, { __APP_VERSION__: 'test', __COMMIT_SHA__: 'test' });
const { default: BackupRestoreSection } = await import('../src/components/settings/BackupRestoreSection.js');

test('backup settings displays records across modes and only allows downloads where files are stored', async (t) => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const downloads: Array<{ filename: string; blob: Blob }> = [];
  let selectedBlob: Blob;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const originalTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, delay: number) => {
    const timer = originalTimer(fn, delay);
    timer.unref();
    timers.push(timer);
    return timer;
  });
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    selectedBlob = blob;
    return 'blob:test-backup';
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: { appendChild() {} },
      createElement() {
        return {
          href: '',
          download: '',
          remove() {},
          click() {
            downloads.push({ filename: this.download, blob: selectedBlob });
          },
        };
      },
    },
  });
  const content = Buffer.from('备份学校\u0000\ufffd');
  const fileSha256 = createHash('sha256').update(content).digest('hex');
  let mode = 'local';
  let schedulerReady = true;
  let historyMode = false;
  let previewMode = false;
  let backupKey: { ready: boolean; source: 'environment' | 'managed' | 'missing' | 'recovery' } = {
    ready: false,
    source: 'missing',
  };
  const restoreRequests: Record<string, unknown>[] = [];
  const downloadedIds: string[] = [];
  const completedDownloads: Record<string, unknown>[] = [];
  const configs: Record<string, unknown>[] = [];
  let failNextConfig = false;
  const encryptedPreviews: Record<string, unknown>[] = [];
  const keyActions: Record<string, unknown>[] = [];
  const kinds = ['manual', 'automatic', 'protection'];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, 'http://localhost');
    if (parsed.searchParams.has('file')) {
      const id = parsed.searchParams.get('file')!;
      downloadedIds.push(id);
      const part = Number(parsed.searchParams.get('part'));
      return Response.json({
        ok: true,
        total: 2,
        content: (part === 0 ? content.subarray(0, 1) : content.subarray(1)).toString('base64'),
        filename:
          mode === 'windows'
            ? `novora-${id}.dump`
            : mode === 'vercel'
              ? `novora-backup-${id}.novora-backup`
              : `${id}.novora-backup`,
        fileSha256,
      });
    }
    if (init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      if (['key-generate', 'key-export', 'key-import'].includes(payload.action)) {
        keyActions.push(payload);
        return Response.json({
          ok: true,
          content: JSON.stringify({ format: 'novora-backup-key-v1', id: 'test-key', key: 'a'.repeat(64) }),
          filename: 'novora-backup-recovery-key.json',
        });
      }
      if (mode === 'vercel' && payload.action === 'create')
        return Response.json({
          ok: true,
          id: '3f456d23-dc88-4954-ad88-9b5fc77f3c70',
          fileSha256,
          filename: 'novora-backup-3f456d23-dc88-4954-ad88-9b5fc77f3c70.novora-backup',
        });
      if (mode === 'vercel' && payload.action === 'downloadComplete') {
        completedDownloads.push(payload);
        return Response.json({ ok: true });
      }
      if (previewMode && payload.action === 'preview')
        return Response.json({
          ok: true,
          checksum: 'a'.repeat(64),
          fileSha256: createHash('sha256').update('backup').digest('hex'),
          bytes: 1234,
          createdAt: 1234,
          tables: [
            { table: 'app_users', rows: 2 },
            { table: 'exam_records', rows: 8 },
            { table: 'exam_announcements', rows: 1 },
          ],
          administrators: ['校务管理员'],
        });
      if (previewMode && payload.action === 'preview-encrypted') {
        encryptedPreviews.push(payload);
        return Response.json({
          ok: true,
          checksum: 'a'.repeat(64),
          fileSha256: createHash('sha256').update('backup').digest('hex'),
          sourceFileSha256: String(payload.checksumFile).split(' ')[0],
          bytes: 1234,
          createdAt: 1234,
          tables: [{ table: 'app_users', rows: 1 }],
          administrators: ['校务管理员'],
        });
      }
      if (previewMode && payload.action === 'restore') restoreRequests.push(payload);
      else configs.push(payload);
      if (payload.action === 'configure' && failNextConfig) {
        failNextConfig = false;
        return Response.json({ ok: false, error: '自动备份设置保存失败' }, { status: 409 });
      }
      return Response.json({ ok: true });
    }
    const allRuns = historyMode
      ? Array.from({ length: 12 }, (_, index) => ({
          id: `run-${index + 1}`,
          kind: 'manual',
          status: 'success',
          created_at: 1234 - index,
          size_bytes: content.length,
        }))
      : [
          ...kinds.map((kind) => ({
            id: kind,
            kind: mode === 'windows' ? 'windows' : kind,
            status: 'success',
            created_at: 1234,
            size_bytes: content.length,
          })),
          { id: 'failed', kind: 'manual', status: 'failed', created_at: 1234, size_bytes: 0 },
        ];
    const offset = Number(parsed.searchParams.get('offset') ?? 0);
    const runs = allRuns.slice(offset, offset + 10);
    return Response.json({
      ok: true,
      mode,
      enabled: true,
      retention: 14,
      frequency: 'daily',
      schedulerReady,
      busy: false,
      maxBytes: 20 * 1024 * 1024,
      github: {
        owner: 'novora-school',
        repository: 'private-backups',
        branch: 'main',
        directory: 'school-data',
        enabled: false,
        configured: true,
        encryptionReady: true,
      },
      email: {
        recipient: 'backup@example.com',
        enabled: false,
        configured: true,
        encryptionReady: true,
      },
      backupKey,
      hasMore: offset + runs.length < allRuns.length,
      runs,
    });
  });
  try {
    for (mode of ['local', 'windows']) {
      await t.test(`${mode}: all successful entries download exact bytes and preserve filenames`, async () => {
        let renderer!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
        });
        try {
          const buttons = renderer.root.findAllByProps({ 'aria-label': '下载备份' });
          assert.equal(buttons.length, 3, 'failed entries must not expose a download');
          for (const button of buttons) {
            const count = downloads.length;
            await act(async () => {
              button.props.onClick();
              for (let attempt = 0; attempt < 50 && downloads.length < count + 2; attempt++)
                await new Promise<void>((resolve) => originalTimer(resolve, 5));
            });
            assert.equal(downloads.length, count + 2);
            const download = downloads.at(-2)!;
            assert.deepEqual(Buffer.from(await download.blob.arrayBuffer()), content);
            assert.match(download.filename, mode === 'windows' ? /^novora-.*\.dump$/ : /\.novora-backup$/);
            const sidecar = downloads.at(-1)!;
            assert.equal(sidecar.filename, `${download.filename}.sha256`);
            assert.equal(
              Buffer.from(await sidecar.blob.arrayBuffer()).toString(),
              `${fileSha256}  ${download.filename}\n`,
            );
          }
          if (mode === 'windows') {
            assert.equal(renderer.root.findAllByProps({ id: 'backup-automatic' }).length, 0);
            assert.equal(renderer.root.findAllByProps({ 'aria-label': '删除备份' }).length, 0);
          }
        } finally {
          act(() => renderer.unmount());
        }
      });
    }
    assert.deepEqual(
      downloadedIds,
      [...kinds, ...kinds].flatMap((kind) => [kind, kind]),
    );
    await t.test('Vercel downloads once and keeps a non-downloadable history record', async () => {
      mode = 'vercel';
      schedulerReady = false;
      const count = downloads.length;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        assert.ok(renderer.root.findByProps({ 'aria-label': '自动备份频率' }));
        assert.equal(renderer.root.findByProps({ id: 'backup-automatic' }).props.disabled, false);
        assert.equal(renderer.root.findAllByProps({ 'aria-label': '下载备份' }).length, 0);
        assert.equal(renderer.root.findAllByProps({ id: 'backup-github-branch' }).length, 0);
        assert.equal(renderer.root.findByProps({ id: 'backup-github-enabled' }).props.disabled, false);
        assert.equal(renderer.root.findByProps({ id: 'backup-email-enabled' }).props.disabled, false);
        assert.equal(renderer.root.findAllByProps({ className: 'set-backup__run-info' }).length, 4);
        assert.equal(renderer.root.findAllByProps({ 'aria-label': '删除备份记录' }).length, 4);
        assert.deepEqual(
          renderer.root
            .findAllByProps({ className: 'set-backup__run-info' })
            .flatMap((run) => run.findAllByType('strong'))
            .map((node) => node.children.join('')),
          ['手动备份', '自动备份', '恢复前保护备份', '手动备份'],
        );
        assert.ok(renderer.root.findAllByType('p').some((node) => node.children.join('').includes('不提供再次下载')));
        const createButton = renderer.root
          .findAllByType('button')
          .find((button) => button.children.includes('生成并下载备份'))!;
        await act(async () => {
          createButton.props.onClick();
          for (let attempt = 0; attempt < 100 && downloads.length < count + 2; attempt++)
            await new Promise<void>((resolve) => originalTimer(resolve, 5));
        });
        assert.equal(downloads.length, count + 2);
        assert.equal(downloads[count].filename, 'novora-backup-3f456d23-dc88-4954-ad88-9b5fc77f3c70.novora-backup');
        assert.equal(downloads[count + 1].filename, `${downloads[count].filename}.sha256`);
        assert.deepEqual(completedDownloads.at(-1), {
          action: 'downloadComplete',
          id: '3f456d23-dc88-4954-ad88-9b5fc77f3c70',
          fileSha256,
        });
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('backup key setup downloads a recovery key file from settings', async () => {
      mode = 'local';
      backupKey = { ready: false, source: 'missing' };
      const count = downloads.length;
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
      const notices: string[] = [];
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          dispatchEvent(event: CustomEvent<{ message?: string }>) {
            if (event.detail.message) notices.push(event.detail.message);
            return true;
          },
        },
      });
      let renderer!: TestRenderer.ReactTestRenderer;
      try {
        await act(async () => {
          renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
        });
        const generate = renderer.root
          .findAllByType('button')
          .find((button) => button.children.includes('生成并下载恢复密钥'))!;
        await act(async () => {
          await generate.props.onClick();
        });
        assert.deepEqual(keyActions.at(-1), { action: 'key-generate' });
        assert.equal(downloads.length, count + 1);
        assert.equal(downloads.at(-1)?.filename, 'novora-backup-recovery-key.json');
        assert.match(await downloads.at(-1)!.blob.text(), /novora-backup-key-v1/);
        assert.ok(notices.some((message) => message.includes('保存在当前设备以外')));
      } finally {
        if (renderer) act(() => renderer.unmount());
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    });
    await t.test('backup setup keeps only the next required section expanded', async () => {
      mode = 'local';
      backupKey = { ready: false, source: 'missing' };
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        assert.deepEqual(
          renderer.root.findAllByType('details').map((section) => section.props.open),
          [true, false, false],
        );
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('automatic backup can be disabled after scheduler configuration is removed', async () => {
      mode = 'local';
      schedulerReady = false;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        const checkbox = renderer.root.findByProps({ id: 'backup-automatic' });
        assert.equal(checkbox.props.disabled, false);
        act(() => checkbox.props.onChange(false));
        const save = renderer.root.findAllByType('button').find((button) => button.children.includes('保存'))!;
        assert.equal(save.props.disabled, false);
        await act(async () => {
          await save.props.onClick();
        });
        assert.equal(configs.at(-1)?.enabled, false);
        assert.equal(configs.at(-1)?.frequency, 'daily');
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('backup history switches pages in groups of ten', async () => {
      mode = 'local';
      schedulerReady = true;
      historyMode = true;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        assert.equal(renderer.root.findAllByProps({ className: 'set-backup__run-info' }).length, 10);
        const next = renderer.root.findAllByType('button').find((button) => button.children.includes('下一页'))!;
        await act(async () => {
          await next.props.onClick();
        });
        assert.deepEqual(
          renderer.root
            .findAllByProps({ className: 'set-backup__run-info' })
            .map((run) => run.findByType('strong').children.join('')),
          ['手动备份', '手动备份'],
        );
        assert.equal(renderer.root.findAllByProps({ className: 'set-backup__run-info' }).length, 2);
        const previous = renderer.root.findAllByType('button').find((button) => button.children.includes('上一页'))!;
        await act(async () => {
          await previous.props.onClick();
        });
        assert.equal(renderer.root.findAllByProps({ className: 'set-backup__run-info' }).length, 10);
      } finally {
        act(() => renderer.unmount());
        historyMode = false;
      }
    });
    await t.test('Vercel automatic backup controls save the selected frequency', async () => {
      mode = 'vercel';
      schedulerReady = true;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        const toggle = renderer.root.findByProps({ id: 'backup-automatic' });
        act(() => toggle.props.onChange(true));
        const frequencySelect = renderer.root.findByType(InlineSelect);
        act(() => frequencySelect.props.onChange('weekly'));
        const save = renderer.root.findAllByType('button').find((button) => button.children.includes('保存'))!;
        await act(async () => {
          await save.props.onClick();
        });
        assert.deepEqual(configs.at(-1), {
          action: 'configure',
          enabled: true,
          retention: 14,
          frequency: 'weekly',
        });
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('Linux automatic backup settings also save weekly frequency', async () => {
      mode = 'local';
      schedulerReady = true;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        act(() => renderer.root.findByProps({ id: 'backup-automatic' }).props.onChange(true));
        const frequencySelect = renderer.root.findAllByType(InlineSelect)[0];
        act(() => frequencySelect.props.onChange('weekly'));
        const save = renderer.root.findAllByType('button').find((button) => button.children.includes('保存'))!;
        await act(async () => {
          await save.props.onClick();
        });
        assert.deepEqual(configs.at(-1), {
          action: 'configure',
          enabled: true,
          retention: 14,
          frequency: 'weekly',
        });
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('backup setting errors use the timed global notification', async () => {
      mode = 'local';
      schedulerReady = true;
      failNextConfig = true;
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
      const notices: Array<{ message?: string; durationMs?: number }> = [];
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          dispatchEvent(event: CustomEvent<{ message?: string; durationMs?: number }>) {
            if (event.detail.message) notices.push(event.detail);
            return true;
          },
        },
      });
      let renderer!: TestRenderer.ReactTestRenderer;
      try {
        await act(async () => {
          renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
        });
        const save = renderer.root.findAllByType('button').find((button) => button.children.includes('保存'))!;
        await act(async () => {
          await save.props.onClick();
        });
        assert.ok(
          notices.some((notice) => notice.message === '自动备份设置保存失败' && notice.durationMs === undefined),
        );
      } finally {
        if (renderer) act(() => renderer.unmount());
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    });
    await t.test('email destination saves recipient and enabled state from settings', async () => {
      mode = 'local';
      schedulerReady = true;
      configs.length = 0;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
      });
      try {
        const toggle = renderer.root.findByProps({ id: 'backup-email-enabled' });
        act(() => toggle.props.onChange(true));
        const save = renderer.root.findAllByType('button').find((button) => button.children.includes('保存邮件配置'))!;
        await act(async () => {
          await save.props.onClick();
        });
        assert.deepEqual(configs.at(-1), {
          action: 'email-configure',
          recipient: 'backup@example.com',
          enabled: true,
        });
      } finally {
        act(() => renderer.unmount());
      }
    });
    await t.test('restore flow previews business content and confirms before replacing data', async () => {
      mode = 'local';
      schedulerReady = true;
      previewMode = true;
      restoreRequests.length = 0;
      let restored = false;
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
      const dialogTitles: string[] = [];
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          dispatchEvent(event: CustomEvent<{ title: string; resolve: (confirmed: boolean) => void }>) {
            dialogTitles.push(event.detail.title);
            event.detail.resolve(true);
            return true;
          },
        },
      });
      let renderer!: TestRenderer.ReactTestRenderer;
      try {
        await act(async () => {
          renderer = TestRenderer.create(
            React.createElement(BackupRestoreSection, {
              onRestored() {
                restored = true;
              },
            }),
          );
        });
        const restoreEntry = renderer.root.findAllByType('button').find((button) => button.children.includes('恢复备份'))!;
        await act(async () => restoreEntry.props.onClick());
        assert.ok(renderer.root.findByProps({ 'aria-labelledby': 'backup-restore-modal-title' }));
        const picker = renderer.root.findAllByType('input').find((input) => input.props.id === 'backup-file-input')!;
        const file = new File([Buffer.from('backup')], 'school-backup.novora-backup');
        await act(async () => {
          picker.props.onChange({ currentTarget: { value: '', files: [file] }, target: { files: [file] } });
          for (
            let attempt = 0;
            attempt < 100 && !renderer.root.findAllByProps({ className: 'set-backup__contents' }).length;
            attempt++
          )
            await new Promise((resolve) => originalTimer(resolve, 10));
        });
        const previews = renderer.root.findAllByProps({ className: 'set-backup__contents' });
        assert.equal(
          previews.length,
          1,
          renderer.root
            .findAllByProps({ role: 'alert' })
            .map((node) => node.children.join(''))
            .join('; '),
        );
        const preview = previews[0];
        const contentText = preview.findAllByType('li').map((item) => item.children[0]);
        assert.deepEqual(contentText, ['管理员账号', '考试记录', '考试公告']);
        assert.equal(
          preview.findAll((node) =>
            ['app_users', 'exam_records', 'exam_announcements'].includes(String(node.children[0] ?? '')),
          ).length,
          0,
        );

        const password = renderer.root.findByProps({ 'aria-label': '当前超级管理员密码' });
        const confirmation = renderer.root.findByProps({ 'aria-label': '输入 RESTORE 确认恢复' });
        act(() => password.props.onChange({ target: { value: 'current-password' } }));
        act(() => confirmation.props.onChange({ target: { value: 'RESTORE' } }));
        const button = renderer.root.findAllByType('button').find((item) => item.children.includes('确认恢复'))!;
        await act(async () => {
          button.props.onClick();
          for (let attempt = 0; attempt < 50 && !restoreRequests.length; attempt++)
            await new Promise((resolve) => originalTimer(resolve, 5));
        });
        assert.equal(restoreRequests.at(-1)?.password, 'current-password');
        assert.equal(restoreRequests.at(-1)?.confirm, 'RESTORE');
        assert.deepEqual(dialogTitles, ['确认恢复备份', '恢复完成']);
        assert.equal(restored, true);
      } finally {
        act(() => renderer.unmount());
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
        previewMode = false;
      }
    });
    await t.test('email attachment restore requires and submits its checksum sidecar', async () => {
      mode = 'local';
      previewMode = true;
      encryptedPreviews.length = 0;
      const encryptedText = '{"format":"encrypted-fixture"}';
      const encryptedBytes = Buffer.from(encryptedText);
      const sourceSha256 = createHash('sha256').update(encryptedBytes).digest('hex');
      const encryptedFile = new File([encryptedBytes], 'novora-backup.enc');
      const sidecar = new File([`${sourceSha256}  ${encryptedFile.name}\n`], `${encryptedFile.name}.sha256`);
      let renderer!: TestRenderer.ReactTestRenderer;
      try {
        await act(async () => {
          renderer = TestRenderer.create(React.createElement(BackupRestoreSection, { onRestored() {} }));
        });
        const restoreEntry = renderer.root.findAllByType('button').find((button) => button.children.includes('恢复备份'))!;
        await act(async () => restoreEntry.props.onClick());
        assert.ok(renderer.root.findByProps({ 'aria-labelledby': 'backup-restore-modal-title' }));
        const picker = renderer.root.findAllByType('input').find((input) => input.props.id === 'backup-file-input')!;
        await act(async () => {
          picker.props.onChange({
            currentTarget: { value: '', files: [encryptedFile, sidecar] },
            target: { files: [encryptedFile, sidecar] },
          });
          for (
            let attempt = 0;
            attempt < 100 && !renderer.root.findAllByProps({ className: 'set-backup__contents' }).length;
            attempt++
          )
            await new Promise((resolve) => originalTimer(resolve, 10));
        });
        assert.equal(encryptedPreviews.length, 1);
        assert.equal(encryptedPreviews[0].filename, encryptedFile.name);
        assert.equal(encryptedPreviews[0].checksumFile, await sidecar.text());
        assert.equal(
          renderer.root.findAllByProps({ className: 'set-backup__contents' }).length,
          1,
          renderer.root
            .findAllByProps({ role: 'alert' })
            .map((node) => node.children.join(''))
            .join('; '),
        );
      } finally {
        act(() => renderer.unmount());
        previewMode = false;
      }
    });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
