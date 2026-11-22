import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertTriangle, CheckCircle2, Clock3, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { DateTimeField } from '../touch-datetime-picker';
import InlineSelect from '../InlineSelect';
import {
  AUDIT_ACTION_FAMILY_OPTIONS,
  AUDIT_ACTION_LABEL,
  auditActionLabel,
  auditResourceText,
} from '../../constants/auditActions';
import { searchAuditLogs, type AuditLog } from '../../services/adminUsers';
import '../../styles/runtime-dashboard.css';
import '../../styles/audit-dashboard.css';

function toTimestamp(value: string, end = false): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? String(parsed + (end ? 59_999 : 0)) : '';
}

function formatDate(value: number): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

function resultLabel(result: AuditLog['result']): string {
  return result === 'success' ? '成功' : result === 'failed' ? '失败' : result === 'rejected' ? '已拒绝' : '未记录';
}

function resultClass(result: AuditLog['result']): string {
  return result === 'success'
    ? 'is-success'
    : result === 'failed'
      ? 'is-failed'
      : result === 'rejected'
        ? 'is-rejected'
        : 'is-unknown';
}

function categoryLabel(category: string): string {
  return (
    (
      { account: '账号与权限', exam: '考试与学校数据', device: '设备', system: '设置与运维', other: '其他' } as Record<
        string,
        string
      >
    )[category] ?? '全部分类'
  );
}

function detailSummary(detail: unknown): string {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return '';
  const data = detail as Record<string, unknown>;
  const values: string[] = [];
  const command = commandDetail(detail).filter(([label]) => label === '指令' || label === '状态');
  values.push(...command.map(([, value]) => value));
  if (typeof data.title === 'string') values.push(data.title);
  if (typeof data.newName === 'string') values.push(data.newName);
  return values.slice(0, 2).join(' · ');
}

function commandDetail(detail: unknown): Array<[string, string]> {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return [];
  const data = detail as Record<string, unknown>;
  const statuses: Record<string, string> = {
    pending: '等待设备领取',
    acknowledged: '设备已执行',
    failed: '设备执行失败',
    expired: '指令已过期',
  };
  const actions: Record<string, string> = {
    pause: '暂停考试',
    resume: '继续考试',
    extend: '延长考试',
    end: '结束考试',
  };
  const entries: Array<[string, string]> = [];
  if (typeof data.commandId === 'string' && data.commandId) entries.push(['指令 ID', data.commandId]);
  if (typeof data.commandAction === 'string' && actions[data.commandAction])
    entries.push(['指令', actions[data.commandAction]]);
  if (typeof data.status === 'string' && statuses[data.status]) entries.push(['状态', statuses[data.status]]);
  if (typeof data.minutes === 'number' && Number.isFinite(data.minutes))
    entries.push(['延长时间', `${data.minutes} 分钟`]);
  return entries;
}

function changeDetail(detail: unknown): Array<[string, string]> {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return [];
  const data = detail as Record<string, unknown>;
  const entries: Array<[string, string]> = [];
  if (typeof data.oldName === 'string' || typeof data.newName === 'string') {
    const oldName = typeof data.oldName === 'string' ? data.oldName : '';
    const newName = typeof data.newName === 'string' ? data.newName : '';
    entries.push(['名称', oldName && newName && oldName !== newName ? `${oldName} → ${newName}` : newName || oldName]);
  }
  if (typeof data.oldEnabled === 'boolean' || typeof data.newEnabled === 'boolean') {
    const label = (value: unknown) => (value === true ? '启用' : value === false ? '停用' : '未记录');
    entries.push([
      '状态',
      data.oldEnabled !== data.newEnabled &&
      typeof data.oldEnabled === 'boolean' &&
      typeof data.newEnabled === 'boolean'
        ? `${label(data.oldEnabled)} → ${label(data.newEnabled)}`
        : label(data.newEnabled ?? data.oldEnabled),
    ]);
  }
  return entries;
}

export default function AuditDashboard() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [username, setUsername] = useState('');
  const [action, setAction] = useState('');
  const [category, setCategory] = useState('');
  const [result, setResult] = useState('');
  const [target, setTarget] = useState('');
  const [applied, setApplied] = useState<Record<string, string>>({});
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState(10);
  const [cursors, setCursors] = useState<string[]>(['']);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<AuditLog | null>(null);
  const requestSequence = useRef(0);
  const summary = React.useMemo(() => {
    const success = logs.filter((item) => item.result === 'success').length;
    const attention = logs.filter((item) => item.result === 'failed' || item.result === 'rejected').length;
    return { success, attention, unknown: Math.max(0, logs.length - success - attention) };
  }, [logs]);

  const load = useCallback(async (filters: Record<string, string>) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError('');
    try {
      const result = await searchAuditLogs(filters);
      if (sequence !== requestSequence.current) return;
      setLogs(result.logs);
      setNextCursor(result.nextCursor);
    } catch (cause) {
      if (sequence !== requestSequence.current) return;
      setError(cause instanceof Error ? cause.message : '审计日志暂时不可用');
      setLogs([]);
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const sequence = requestSequence;
    void load({ limit: '10' });
    return () => {
      sequence.current++;
    };
  }, [load]);

  useEffect(() => {
    if (!selected) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [selected]);

  const apply = (event: React.FormEvent) => {
    event.preventDefault();
    const filters = {
      from: toTimestamp(from),
      to: toTimestamp(to, true),
      username: username.trim(),
      action: action.trim(),
      category,
      result,
      target: target.trim(),
    };
    setApplied(filters);
    setPage(0);
    setCursors(['']);
    void load({ ...filters, limit: String(pageSize) });
  };

  const reset = () => {
    setFrom('');
    setTo('');
    setUsername('');
    setAction('');
    setCategory('');
    setResult('');
    setTarget('');
    setApplied({});
    setPage(0);
    setCursors(['']);
    void load({ limit: String(pageSize) });
  };

  return (
    <section id="set-group-audit" className="set-group runtime-dashboard audit-dashboard" data-group="audit">
      <header className="runtime-header">
        <div>
          <h2>
            <ShieldCheck size={22} /> 审计日志
          </h2>
          <p>管理员与系统操作 · 学校范围</p>
        </div>
        <div className="runtime-actions">
          <button
            type="button"
            className="set-btn"
            onClick={() => { setPage(0); setCursors(['']); void load({ ...applied, limit: String(pageSize) }); }}
            disabled={loading}
            title="刷新审计日志"
          >
            <RefreshCw size={15} className={loading ? 'audit-spin' : undefined} /> 刷新
          </button>
        </div>
      </header>
      <div className="audit-summary" aria-label="审计记录概览">
        <div className="audit-summary__item">
          <span className="audit-summary__icon">
            <Activity size={16} />
          </span>
          <span>
            <small>已加载记录</small>
            <strong>{logs.length}</strong>
          </span>
        </div>
        <div className="audit-summary__item is-success">
          <span className="audit-summary__icon">
            <CheckCircle2 size={16} />
          </span>
          <span>
            <small>成功</small>
            <strong>{summary.success}</strong>
          </span>
        </div>
        <div className="audit-summary__item is-attention">
          <span className="audit-summary__icon">
            <AlertTriangle size={16} />
          </span>
          <span>
            <small>失败 / 拒绝</small>
            <strong>{summary.attention}</strong>
          </span>
        </div>
        <div className="audit-summary__item is-unknown">
          <span className="audit-summary__icon">
            <Clock3 size={16} />
          </span>
          <span>
            <small>历史未标记</small>
            <strong>{summary.unknown}</strong>
          </span>
        </div>
      </div>
      <form className="runtime-filters audit-filters" onSubmit={apply}>
        <label>
          开始时间
          <DateTimeField
            mode="datetime"
            className="set-date-time-field"
            showFieldPreview={false}
            value={from}
            onChange={setFrom}
          />
        </label>
        <label>
          结束时间
          <DateTimeField
            mode="datetime"
            className="set-date-time-field"
            showFieldPreview={false}
            value={to}
            onChange={setTo}
          />
        </label>
        <label>
          操作者
          <input
            className="set-input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="用户名"
          />
        </label>
        <label>
          分类
          <InlineSelect
            className="set-input"
            value={category}
            onChange={setCategory}
            ariaLabel="筛选分类"
            options={[
              { value: '', label: '全部分类' },
              { value: 'account', label: '账号与权限' },
              { value: 'exam', label: '考试与学校数据' },
              { value: 'device', label: '设备' },
              { value: 'system', label: '设置与运维' },
              { value: 'other', label: '其他' },
            ]}
          />
        </label>
        <label>
          动作
          <InlineSelect
            className="set-input"
            value={action}
            onChange={setAction}
            ariaLabel="筛选操作"
            options={[
              { value: '', label: '全部操作' },
              ...Object.entries(AUDIT_ACTION_LABEL).map(([value, label]) => ({ value, label })),
              { value: 'exam.record.', label: '考试记录操作' },
              { value: 'device.command.', label: '设备指令' },
              ...AUDIT_ACTION_FAMILY_OPTIONS,
            ]}
          />
        </label>
        <label>
          结果
          <InlineSelect
            className="set-input"
            value={result}
            onChange={setResult}
            ariaLabel="筛选结果"
            options={[
              { value: '', label: '全部结果' },
              { value: 'success', label: '成功' },
              { value: 'failed', label: '失败' },
              { value: 'rejected', label: '已拒绝' },
              { value: 'unknown', label: '未记录' },
            ]}
          />
        </label>
        <label>
          对象
          <input
            className="set-input"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            placeholder="资源类型或 ID"
          />
        </label>
        <div className="audit-filter-actions">
          <button type="submit" className="set-btn set-btn--primary">
            <Search size={15} /> 查询
          </button>
          <button type="button" className="set-btn" onClick={reset} disabled={loading}>
            重置
          </button>
        </div>
      </form>
      {error && (
        <div className="set-note set-note--warn" role="alert">
          {error}
        </div>
      )}
      <div className="runtime-list-heading audit-list-heading">
        <div>
          <h3>操作记录</h3>
          <small>
            {categoryLabel(applied.category || '')} ·{' '}
            {loading && !logs.length ? '正在读取…' : `已加载 ${logs.length} 条`}
          </small>
        </div>
        {nextCursor && <span className="audit-list-heading__live">还有更多记录</span>}
      </div>
      <div className="runtime-table-wrap audit-table-wrap">
        <table className="runtime-table audit-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>操作者</th>
              <th>动作</th>
              <th>结果</th>
              <th>对象</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((log) => (
              <tr key={log.id}>
                <td data-label="时间" className="audit-time-cell">
                  <span className="audit-time-cell__line" />
                  <time dateTime={new Date(log.createdAt).toISOString()}>{formatDate(log.createdAt)}</time>
                </td>
                <td data-label="操作者" className="audit-operator-cell">
                  <span className="audit-operator-avatar">{(log.username || '系').slice(0, 1).toUpperCase()}</span>
                  <strong>{log.username || '系统'}</strong>
                </td>
                <td data-label="动作" className="audit-action-cell">
                  <button
                    type="button"
                    className="runtime-event-link"
                    title={log.action}
                    onClick={() => setSelected(log)}
                  >
                    {auditActionLabel(log.action)}
                  </button>
                  {detailSummary(log.detail) && <small>{detailSummary(log.detail)}</small>}
                </td>
                <td data-label="结果">
                  <span className={`audit-result ${resultClass(log.result)}`}>
                    <i />
                    {resultLabel(log.result)}
                  </span>
                </td>
                <td data-label="对象">
                  <code title={log.resourceId || log.resourceType}>
                    {auditResourceText(log.resourceType, log.resourceId)}
                  </code>
                </td>
              </tr>
            ))}
            {!logs.length && !loading && !error && (
              <tr>
                <td colSpan={5} className="audit-table__empty">
                  暂无符合条件的审计记录
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="audit-dashboard__footer runtime-actions runtime-pagination">
        <span>第 {page + 1} 页 · 本页 {logs.length} 条</span>
        <label className="log-page-size">每页 <InlineSelect className="set-input" ariaLabel="审计日志每页条数" value={String(pageSize)} options={[10, 20, 50].map((n) => ({ value: String(n), label: String(n) }))} onChange={(value) => { setPageSize(Number(value)); setPage(0); setCursors(['']); void load({ ...applied, limit: value }); }} /> 条</label>
        <button type="button" className="set-btn" disabled={loading || page === 0} onClick={() => { const previous = page - 1; setPage(previous); void load({ ...applied, limit: String(pageSize), cursor: cursors[previous] }); }}>上一页</button>
        <button type="button" className="set-btn" disabled={loading || !nextCursor} onClick={() => { if (!nextCursor) return; setCursors((previous) => [...previous.slice(0, page + 1), nextCursor]); setPage(page + 1); void load({ ...applied, limit: String(pageSize), cursor: nextCursor }); }}>下一页</button>
      </div>
      {selected &&
        createPortal(
          <div
            className="runtime-modal-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setSelected(null);
            }}
          >
          <section
            className="runtime-modal audit-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="audit-detail-title"
          >
            <header className="runtime-modal__header">
              <div>
                <span className="audit-modal__eyebrow">审计记录</span>
                <h2 id="audit-detail-title">{auditActionLabel(selected.action)}</h2>
                <p>{selected.username || '系统'} · {formatDate(selected.createdAt)}</p>
              </div>
              <button
                type="button"
                className="runtime-icon-button"
                aria-label="关闭操作详情"
                title="关闭"
                onClick={() => setSelected(null)}
              >
                <X size={19} />
              </button>
            </header>
            <div className="runtime-modal__body">
              <div className="audit-modal__statusbar">
                <span className={`audit-result ${resultClass(selected.result)}`}>
                  <i />
                  {resultLabel(selected.result)}
                </span>
                <span>{formatDate(selected.createdAt)}</span>
              </div>
              <dl className="audit-detail-list">
                <div>
                  <dt>时间</dt>
                  <dd>{formatDate(selected.createdAt)}</dd>
                </div>
                <div>
                  <dt>操作者</dt>
                  <dd>{selected.username || '系统'}</dd>
                </div>
                <div>
                  <dt>操作</dt>
                  <dd>{auditActionLabel(selected.action)}</dd>
                </div>
                <div>
                  <dt>操作代码</dt>
                  <dd>
                    <code>{selected.action}</code>
                  </dd>
                </div>
                <div>
                  <dt>结果</dt>
                  <dd>{resultLabel(selected.result)}</dd>
                </div>
                <div>
                  <dt>对象</dt>
                  <dd>{auditResourceText(selected.resourceType, '')}</dd>
                </div>
                <div>
                  <dt>对象 ID</dt>
                  <dd>
                    <code>{selected.resourceId || '未记录'}</code>
                  </dd>
                </div>
                {selected.gradeId && (
                  <div>
                    <dt>年级 ID</dt>
                    <dd>{selected.gradeId}</dd>
                  </div>
                )}
                {selected.classId && (
                  <div>
                    <dt>班级 ID</dt>
                    <dd>{selected.classId}</dd>
                  </div>
                )}
                {commandDetail(selected.detail).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
                {changeDetail(selected.detail).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </section>
          </div>,
          document.body,
        )}
    </section>
  );
}
