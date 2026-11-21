import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { DateTimeField } from '../touch-datetime-picker';
import { auditActionLabel, auditResourceText } from '../../constants/auditActions';
import { searchAuditLogs, type AuditLog } from '../../services/adminUsers';
import '../../styles/audit-dashboard.css';

function toTimestamp(value: string, end = false): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? String(parsed + (end ? 59_999 : 0)) : '';
}

function formatDate(value: number): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

export default function AuditDashboard() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [username, setUsername] = useState('');
  const [action, setAction] = useState('');
  const [target, setTarget] = useState('');
  const [applied, setApplied] = useState<Record<string, string>>({});
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (filters: Record<string, string>, append = false) => {
    setLoading(true);
    setError('');
    try {
      const result = await searchAuditLogs(filters);
      setLogs((previous) => (append ? [...previous, ...result.logs] : result.logs));
      setNextCursor(result.nextCursor);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '审计日志暂时不可用');
      if (!append) setLogs([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load({});
  }, [load]);

  const apply = (event: React.FormEvent) => {
    event.preventDefault();
    const filters = {
      from: toTimestamp(from),
      to: toTimestamp(to, true),
      username: username.trim(),
      action: action.trim(),
      target: target.trim(),
    };
    setApplied(filters);
    void load(filters);
  };

  const loadMore = () => {
    if (!nextCursor || loading) return;
    const next = { ...applied, cursor: nextCursor };
    void load(next, true);
  };

  return (
    <section id="set-group-audit" className="set-group audit-dashboard" data-group="audit">
      <header className="audit-dashboard__header">
        <div>
          <div className="audit-dashboard__eyebrow">
            <ShieldCheck size={15} /> 责任追溯
          </div>
          <h2 className="set-group__title">审计日志</h2>
          <p className="audit-dashboard__lead">
            记录管理员和系统对业务对象执行的关键操作。这里不显示设备运行事件或异常堆栈。
          </p>
        </div>
        <button
          type="button"
          className="set-btn"
          onClick={() => void load(applied)}
          disabled={loading}
          title="刷新审计日志"
        >
          <RefreshCw size={15} className={loading ? 'audit-spin' : undefined} /> 刷新
        </button>
      </header>
      <form className="audit-filters" onSubmit={apply}>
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
          动作
          <input
            className="set-input"
            value={action}
            onChange={(event) => setAction(event.target.value)}
            placeholder="如 exam.publish"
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
        <button type="submit" className="set-btn set-btn--primary">
          <Search size={15} /> 查询
        </button>
      </form>
      {error && (
        <div className="set-note set-note--warn" role="alert">
          {error}
        </div>
      )}
      <div className="audit-dashboard__meta">
        {loading && !logs.length ? '正在读取…' : `当前显示 ${logs.length} 条`}
      </div>
      <div className="audit-table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>操作者</th>
              <th>动作</th>
              <th>对象</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((log) => (
              <tr key={log.id}>
                <td>
                  <time dateTime={new Date(log.createdAt).toISOString()}>{formatDate(log.createdAt)}</time>
                </td>
                <td>
                  <strong>{log.username || '系统'}</strong>
                </td>
                <td>
                  <span title={log.action}>{auditActionLabel(log.action)}</span>
                </td>
                <td>
                  <code title={log.resourceId || log.resourceType}>
                    {auditResourceText(log.resourceType, log.resourceId)}
                  </code>
                </td>
              </tr>
            ))}
            {!logs.length && !loading && !error && (
              <tr>
                <td colSpan={4} className="audit-table__empty">
                  暂无符合条件的审计记录
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {nextCursor && (
        <div className="audit-dashboard__footer">
          <button type="button" className="set-btn" onClick={loadMore} disabled={loading}>
            加载更多
          </button>
        </div>
      )}
    </section>
  );
}
