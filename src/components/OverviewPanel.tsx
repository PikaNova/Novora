import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AdminModalPortal from './AdminModalPortal';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  Database,
  GraduationCap,
  MonitorCheck,
  RefreshCw,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import type { MajorExam } from '../types';
import { findMajorConflicts } from '../utils/examConflicts';
import type { WeeklyPlan } from '../types/exam';
import type { SchoolClass, SchoolGrade } from '../types/school';
import {
  fetchExamsFromServer,
  getLastExamApiError,
  type AdminUserContext,
  type ExamPayload,
} from '../services/examService';
import { fetchDeviceBindings, type DeviceBindingInfo } from '../services/classBinding';
import { fetchAuditOverview, type AuditLog } from '../services/adminUsers';
import { auditActionLabel, auditResourceText } from '../constants/auditActions';
import type { LoginFailureAlert } from '../shared/authContracts';
import { adminSectionUrl } from '../hooks/admin/adminRoutes';
import type { SyncState } from '../hooks/admin/adminPageUtils';
import { getQuickMajorDisplayStatus } from '../utils/majorDisplayStatus';
import { parseZonedTime } from '../utils/zonedTime';
import { DEVICE_ONLINE_WINDOW_MS, isDeviceExamPaused, isDeviceInExam } from '../shared/deviceContracts';
import Skeleton from './Skeleton';

const ONLINE_MS = DEVICE_ONLINE_WINDOW_MS;
type OverviewDetail = 'online' | 'majors' | 'database' | 'attention';
const HIGH_RISK_ACTIONS = new Set([
  'database.reset',
  'device.revoke',
  'user.delete',
  'user.password.reset',
  'user.credentials.change',
  'role.delete',
]);

function useCountUp(value: number, duration = 700): number {
  const [display, setDisplay] = useState(value);
  const fromRef = useRef(value);
  useEffect(() => {
    const from = fromRef.current;
    if (from === value) return;
    fromRef.current = value;
    const start = performance.now();
    let raf = 0;
    const tick = (time: number) => {
      const progress = Math.min(1, (time - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(Math.round(from + (value - from) * eased));
      if (progress < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return display;
}

function formatDetailTime(value: unknown) {
  const numeric = typeof value === 'number' ? value : Number(value);
  const normalized = Number.isFinite(numeric) && numeric > 0 && numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  if (!Number.isFinite(normalized)) return '时间未知';
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime())) return '时间未知';
  return date.toLocaleString('zh-CN', { hour12: false });
}

const DETAIL_NUMBER_LABEL: ReadonlyMap<string, string> = new Map([
  ['count', '数量'],
  ['added', '新增'],
  ['removed', '删除'],
  ['updated', '更新'],
  ['items', '条目'],
  ['ruleCount', '规则数'],
  ['replaced', '覆盖了原有绑定'],
  ['created', '新建'],
]);

function auditDetailSummary(detail: unknown, fallback = '云端数据已更新') {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return fallback;
  const source = detail as Record<string, unknown>;
  const parts: string[] = [];
  const updatedAt = source.updatedAt ?? source.updated_at;
  if (updatedAt) parts.push(`更新时间 ${formatDetailTime(updatedAt)}`);
  const names = ['majorName', 'className', 'gradeName', 'subject', 'title']
    .map((key) => source[key])
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (names.length) parts.push(names.slice(0, 2).join(' · '));
  // 键名也要中文化：这里以前直接印 `count: 3`、`added: 2`，学校管理员读不懂。
  DETAIL_NUMBER_LABEL.forEach((label, key) => {
    const value = source[key];
    if (typeof value === 'boolean') {
      if (value) parts.push(label);
      return;
    }
    if (value == null || value === '' || !Number.isFinite(Number(value))) return;
    parts.push(`${label} ${value}`);
  });
  return parts.length ? parts.slice(0, 3).join('；') : fallback;
}

/** 首页那两处日志的第二行：优先显示详情摘要，没摘要时退到「对哪条资源做的」。 */
function auditSecondaryText(log: AuditLog): string {
  const detail = auditDetailSummary(log.detail, '');
  if (detail) return detail;
  const resource = auditResourceText(log.resourceType, log.resourceId);
  return resource === '—' ? '操作详情已记录' : resource;
}

function cloudChangeLabel(log: AuditLog) {
  if (log.action === 'exam-data.update') return '同步了考试、班级或系统设置改动';
  if (log.action.startsWith('exam-data.')) return `${auditActionLabel(log.action)}并同步到学校服务`;
  if (log.action === 'database.reset') return '执行了数据重置';
  return auditActionLabel(log.action);
}

function highRiskLabel(log: AuditLog) {
  const labels: Record<string, string> = {
    'database.reset': '重置了数据库数据',
    'device.revoke': '撤销了设备绑定',
    'user.delete': '删除了管理账号',
    'user.password.reset': '重置了管理账号密码',
    'user.credentials.change': '修改了账号凭据',
    'role.delete': '删除了用户角色',
  };
  return labels[log.action] || auditActionLabel(log.action);
}

interface Props {
  user: AdminUserContext;
  grades: SchoolGrade[];
  classes: SchoolClass[];
  majors: MajorExam[];
  weeklyPlans: WeeklyPlan[];
  syncState: SyncState;
  syncLabel: string;
  online: boolean;
  onQuickPublish?: () => void;
}

export default function OverviewPanel({
  user,
  grades,
  classes,
  majors,
  weeklyPlans,
  syncState,
  syncLabel,
  online,
  onQuickPublish,
}: Props) {
  const [devices, setDevices] = useState<DeviceBindingInfo[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [lastSuccessfulRefreshAt, setLastSuccessfulRefreshAt] = useState<number | null>(null);
  const [detailOpen, setDetailOpen] = useState<OverviewDetail | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [loginFailureAlerts, setLoginFailureAlerts] = useState<LoginFailureAlert[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [cloudSnapshot, setCloudSnapshot] = useState<ExamPayload | null>(null);
  const [cloudOverviewError, setCloudOverviewError] = useState('');
  const [cloudOverviewLoaded, setCloudOverviewLoaded] = useState(false);

  const liveGrades = cloudSnapshot?.grades ?? grades;
  const liveClasses = cloudSnapshot?.classes ?? classes;
  const liveMajors = cloudSnapshot?.majors ?? majors;
  const liveWeeklyPlans = cloudSnapshot?.weeklyPlans ?? weeklyPlans;
  const scope = useMemo(() => {
    if (user.permissions.includes('*') || user.scopes.some((item) => item.type === 'all'))
      return {
        gradeIds: new Set(liveGrades.map((item) => item.id)),
        classIds: new Set(liveClasses.map((item) => item.id)),
      };
    const gradeIds = new Set(user.scopes.filter((item) => item.type === 'grade').map((item) => item.gradeId));
    const classIds = new Set(user.scopes.filter((item) => item.type === 'class').map((item) => item.classId));
    liveClasses.forEach((item) => {
      if (gradeIds.has(item.gradeId)) classIds.add(item.id);
    });
    return { gradeIds, classIds };
  }, [liveClasses, liveGrades, user.permissions, user.scopes]);

  const loadDevices = useCallback(async (): Promise<boolean> => {
    try {
      const result = await fetchDeviceBindings();
      setDevices(result.bindings.filter((item) => scope.classIds.has(item.classId)));
      setDeviceError('');
      return true;
    } catch (error) {
      setDeviceError(error instanceof Error ? error.message : '设备状态读取失败');
      return false;
    }
  }, [scope]);

  const loadCloudOverview = useCallback(async (): Promise<boolean> => {
    const remote = await fetchExamsFromServer();
    if (!remote) {
      const apiError = getLastExamApiError();
      setCloudOverviewError(apiError?.message || '云端考试数据读取失败');
      setCloudOverviewLoaded(true);
      return false;
    }
    setCloudSnapshot(remote);
    setCloudOverviewError('');
    setCloudOverviewLoaded(true);
    return true;
  }, []);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      if (alive) {
        setNow(Date.now());
        const [devicesLoaded, cloudLoaded] = await Promise.all([loadDevices(), loadCloudOverview()]);
        if (alive && devicesLoaded && cloudLoaded) setLastSuccessfulRefreshAt(Date.now());
      }
    };
    void refresh();
    // 10 秒一轮对概览太密：快照即使命中 304 也要占一个请求，设备列表则是实打实的 14 KB。
    // 30 秒与仪表盘（DashboardPanel）同档；写操作后仍由事件触发即时刷新。
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [loadCloudOverview, loadDevices]);

  const majorVisibleToScope = (major: MajorExam) => {
    const gradeVisible = !major.targetGradeIds?.length || major.targetGradeIds.some((id) => scope.gradeIds.has(id));
    const classVisible = !major.targetClassIds?.length || major.targetClassIds.some((id) => scope.classIds.has(id));
    return gradeVisible && classVisible;
  };
  const scopedMajors = liveMajors.filter(majorVisibleToScope);
  const activeMajors = scopedMajors.filter((major) =>
    major.items.some((item) => item.enabled && parseZonedTime(item.endTime) >= now),
  );
  const scopedPlans = liveWeeklyPlans.filter((plan) => scope.classIds.has(plan.classId));
  const onlineDevices = devices.filter((item) => !item.revoked && now - item.lastSeenAt <= ONLINE_MS);
  const runningDevices = onlineDevices.filter((item) => isDeviceInExam(item.status));
  const conflictClasses = liveClasses.filter((item) => scope.classIds.has(item.id));
  const majorConflicts = findMajorConflicts(activeMajors, conflictClasses);
  const syncHealthLabel =
    !online || syncState === 'offline'
      ? '等待联网'
      : syncState === 'error'
        ? '同步异常'
        : syncState === 'saving'
          ? '同步中'
          : syncState === 'loading'
            ? '连接中'
            : cloudOverviewError
              ? '读取异常'
              : '运行正常';
  const syncHealthTone = syncState === 'saved' && online && !cloudOverviewError ? 'is-ok' : 'is-warn';
  const cloudDataLabel = cloudOverviewError ? '读取异常' : cloudOverviewLoaded ? '连接正常' : '连接中';
  const deviceHealthIssue = !!deviceError || (devices.length > 0 && onlineDevices.length === 0);
  const deviceHealthLabel = deviceError
    ? '读取异常'
    : devices.length === 0
      ? '暂无设备'
      : onlineDevices.length === devices.length
        ? '全部在线'
        : onlineDevices.length > 0
          ? '部分在线'
          : '全部离线';
  const quickMajorDisplayStatuses: Array<{
    major: MajorExam;
    status: NonNullable<ReturnType<typeof getQuickMajorDisplayStatus>>;
  }> = [];
  scopedMajors.forEach((major) => {
    if (!major.temporary || major.endedAt) return;
    if (!major.items.some((item) => item.enabled && new Date(item.endTime).getTime() >= now)) return;
    const status = getQuickMajorDisplayStatus(major, scopedMajors, now, liveClasses);
    if (status) quickMajorDisplayStatuses.push({ major, status });
  });
  const canReadAudit = user.permissions.includes('*') || user.permissions.includes('audit.read');
  const cloudChangeLogs = auditLogs
    .filter((item) => item.action.startsWith('exam-data.') || item.action === 'database.reset')
    .slice(0, 12);
  const highRiskLogs = auditLogs.filter((item) => HIGH_RISK_ACTIONS.has(item.action)).slice(0, 12);
  const activeErrorCount =
    (deviceError ? 1 : 0) +
    (cloudOverviewError ? 1 : 0) +
    (auditError ? 1 : 0) +
    devices.filter((item) => item.revoked).length +
    majorConflicts.length;
  const riskCount = highRiskLogs.length + activeErrorCount + loginFailureAlerts.length;
  const detailTitle =
    detailOpen === 'online'
      ? '在线设备'
      : detailOpen === 'majors'
        ? '待执行大型考试'
        : detailOpen === 'database'
          ? '云端数据状态'
          : '最近高风险操作';

  const loadAuditLogs = useCallback(async () => {
    if (!canReadAudit) return;
    setAuditLoading(true);
    setAuditError('');
    try {
      const overview = await fetchAuditOverview();
      setAuditLogs(overview.logs);
      setLoginFailureAlerts(overview.loginFailureAlerts);
    } catch (error) {
      setAuditError(error instanceof Error ? error.message : '云端变更记录读取失败');
    } finally {
      setAuditLoading(false);
    }
  }, [canReadAudit]);

  useEffect(() => {
    if (!canReadAudit) return;
    void loadAuditLogs();
    const timer = window.setInterval(() => void loadAuditLogs(), 30_000);
    return () => window.clearInterval(timer);
  }, [canReadAudit, loadAuditLogs]);

  const openDetail = (detail: OverviewDetail) => {
    setDetailOpen(detail);
  };

  const enabledPlanCount = scopedPlans.filter((item) => item.enabled).length;
  const displayOnline = useCountUp(onlineDevices.length);
  const displayMajors = useCountUp(activeMajors.length);
  const displayPlans = useCountUp(enabledPlanCount);
  const displayRisk = useCountUp(riskCount);
  const displayGrades = useCountUp(scope.gradeIds.size);
  const displayClasses = useCountUp(scope.classIds.size);

  return (
    <main className="ovd">
      <header className="ovd__head">
        <div className="ovd__title">
          <span>项目运行情况</span>
          <h2>{user.roleId === 'super_admin' ? '全校仪表盘' : '管理年级仪表盘'}</h2>
          <p>实时掌握考试、设备和数据同步状态</p>
        </div>
        <div className="ovd__actions">
          <span className="ovd-refresh">
            <RefreshCw size={13} aria-hidden="true" />
            {lastSuccessfulRefreshAt
              ? `更新于 ${new Date(lastSuccessfulRefreshAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : '等待首次成功刷新'}
          </span>
          <strong className={`ovd-sync ${syncHealthTone}`}>
            <i aria-hidden="true" />
            {syncLabel}
          </strong>
        </div>
      </header>

      <section className="ovd-capsules" aria-label="核心状态">
        <button type="button" className="ovd-capsule is-live" onClick={() => openDetail('online')}>
          <span className="ovd-capsule__icon">
            <MonitorCheck size={18} />
          </span>
          <span className="ovd-capsule__body">
            <small>在线设备</small>
            <strong>{displayOnline}</strong>
            <em>
              共 {devices.length} 台 · {runningDevices.length} 台考试中
            </em>
          </span>
        </button>
        <button type="button" className="ovd-capsule" onClick={() => openDetail('majors')}>
          <span className="ovd-capsule__icon">
            <CalendarClock size={18} />
          </span>
          <span className="ovd-capsule__body">
            <small>待执行大型考试</small>
            <strong>{displayMajors}</strong>
            <em>{displayPlans} 个启用周测计划</em>
          </span>
        </button>
        <button type="button" className="ovd-capsule" onClick={() => openDetail('database')}>
          <span className="ovd-capsule__icon">
            <Database size={18} />
          </span>
          <span className="ovd-capsule__body">
            <small>云端数据状态</small>
            <strong>{cloudDataLabel}</strong>
            <em>
              {displayGrades} 个年级 · {displayClasses} 个班级
            </em>
          </span>
        </button>
        <button
          type="button"
          className={`ovd-capsule${riskCount ? ' is-warn' : ''}`}
          onClick={() => openDetail('attention')}
        >
          <span className="ovd-capsule__icon">
            <AlertTriangle size={18} />
          </span>
          <span className="ovd-capsule__body">
            <small>最近高风险操作</small>
            <strong>{displayRisk}</strong>
            <em>
              {activeErrorCount
                ? '存在同步、设备或排期异常'
                : loginFailureAlerts.length
                  ? `${loginFailureAlerts.length} 个账号登录失败预警`
                  : highRiskLogs.length
                    ? `${highRiskLogs.length} 条近期操作记录`
                    : '暂无高风险操作'}
            </em>
          </span>
        </button>
      </section>

      <section className="ovd-health" aria-label="运行健康">
        <div className={`ovd-health__item ${syncHealthTone}`}>
          <span className="ovd-health__icon">
            <ShieldCheck size={16} />
          </span>
          <span>
            <small>数据同步</small>
            <strong>{syncHealthLabel}</strong>
          </span>
          <em>{syncLabel}</em>
        </div>
        <div className={`ovd-health__item${deviceHealthIssue ? ' is-warn' : devices.length ? ' is-ok' : ''}`}>
          <span className="ovd-health__icon">
            <MonitorCheck size={16} />
          </span>
          <span>
            <small>设备心跳</small>
            <strong>{deviceHealthLabel}</strong>
          </span>
          <em>
            {deviceError
              ? '状态暂不可用'
              : devices.length
                ? `${onlineDevices.length}/${devices.length} 在线`
                : '暂无已绑定设备'}
          </em>
        </div>
        <div className={`ovd-health__item${majorConflicts.length ? ' is-danger' : ' is-ok'}`}>
          <span className="ovd-health__icon">
            <CheckCircle2 size={16} />
          </span>
          <span>
            <small>考试排期</small>
            <strong>{majorConflicts.length ? '需要检查' : '无冲突'}</strong>
          </span>
          <em>{activeMajors.length} 场进行中或待执行</em>
        </div>
        <div className="ovd-health__item">
          <span className="ovd-health__icon">
            <Database size={16} />
          </span>
          <span>
            <small>授权范围</small>
            <strong>{scope.gradeIds.size} 个年级</strong>
          </span>
          <em>{scope.classIds.size} 个班级可见</em>
        </div>
      </section>

      <section className="ovd-quick" aria-label="快捷入口">
        {onQuickPublish && (
          <button type="button" className="ovd-quick__card ovd-quick__card--primary" onClick={onQuickPublish}>
            <Zap size={18} />
            <span>统一添加单科考试</span>
            <small>快速发布单科考试</small>
          </button>
        )}
        <a className="ovd-quick__card" href={adminSectionUrl({ tab: 'dashboard' })}>
          <BarChart3 size={18} />
          <span>数据大屏</span>
          <small>全校/年级考试总览</small>
        </a>
        <a className="ovd-quick__card" href={adminSectionUrl({ tab: 'exam', view: 'schedule' })}>
          <GraduationCap size={18} />
          <span>大型考试</span>
          <small>安排与下发分考试</small>
        </a>
        <a className="ovd-quick__card" href={adminSectionUrl({ tab: 'exam', view: 'weekly' })}>
          <CalendarDays size={18} />
          <span>周测计划</span>
          <small>班级周测与调课</small>
        </a>
      </section>

      <section className="ovd-panels">
        <section className="ovd-panel">
          <header>
            <h3>
              <Activity size={15} /> 正在进行
            </h3>
            <span>{runningDevices.length ? `${runningDevices.length} 台设备` : '暂无'}</span>
          </header>
          {runningDevices.length ? (
            <div className="ovd-running">
              {runningDevices.map((item) => (
                <div key={item.instanceId}>
                  <strong>{item.currentSubject || '考试'}</strong>
                  <span>
                    {item.currentExam || '当前考试'} ·{' '}
                    {liveClasses.find((value) => value.id === item.classId)?.name || '未识别班级'}
                  </span>
                  <small>{item.instanceId}</small>
                </div>
              ))}
            </div>
          ) : (
            <p className="ovd-empty">当前管理范围内没有正在考试的设备。</p>
          )}
        </section>

        {quickMajorDisplayStatuses.length > 0 && (
          <section className="ovd-panel">
            <header>
              <h3>
                <Zap size={15} /> 临时统一考试显示状态
              </h3>
              <span>{quickMajorDisplayStatuses.length} 场</span>
            </header>
            <div className="ovd-running">
              {quickMajorDisplayStatuses.map(({ major, status }) => (
                <div key={major.id} className={`overview-display-status is-${status.tone}`}>
                  <strong>{major.name}</strong>
                  <span>{status.label}</span>
                  <small>{status.detail}</small>
                </div>
              ))}
            </div>
          </section>
        )}

        {majorConflicts.length > 0 && (
          <section className="ovd-panel ovd-panel--danger">
            <header>
              <h3>
                <AlertTriangle size={15} /> 大型考试冲突
              </h3>
              <span>{new Set(majorConflicts).size} 组</span>
            </header>
            <div className="ovd-running">
              {[...new Set(majorConflicts)].map((label) => (
                <div key={label}>
                  <strong>{label}</strong>
                  <span>适用范围和考试时间存在重叠，请在大型考试模块核对。</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {canReadAudit && (
          <section className="ovd-panel">
            <header>
              <h3>
                <Activity size={15} /> 最近高风险操作
              </h3>
              <span>{highRiskLogs.length ? `${highRiskLogs.length} 条` : '暂无'}</span>
            </header>
            {auditLoading && !highRiskLogs.length ? (
              <Skeleton variant="list" rows={3} />
            ) : highRiskLogs.length ? (
              <div className="ovd-running">
                {highRiskLogs.slice(0, 4).map((log) => (
                  <div key={log.id}>
                    <strong title={log.action}>{highRiskLabel(log)}</strong>
                    <span>
                      {log.username || '系统'} · {formatDetailTime(log.createdAt)}
                    </span>
                    <small>{auditSecondaryText(log)}</small>
                  </div>
                ))}
              </div>
            ) : (
              <p className="ovd-empty">暂无近期高风险操作。</p>
            )}
            <button type="button" className="ovd-panel__more" onClick={() => openDetail('attention')}>
              查看完整记录与登录失败预警
            </button>
          </section>
        )}
      </section>

      {detailOpen && (
        <AdminModalPortal className="overview-device-drawer" role="dialog" aria-modal="true" aria-label={detailTitle}>
          <button className="overview-device-drawer__backdrop" aria-label="关闭" onClick={() => setDetailOpen(null)} />
          <aside>
            <header>
              <div>
                <span>当前授权范围</span>
                <h3>{detailTitle}</h3>
              </div>
              <button className="admin-btn" onClick={() => setDetailOpen(null)} aria-label="关闭">
                <X size={17} />
              </button>
            </header>
            <div className="overview-device-drawer__list">
              {detailOpen === 'online' &&
                (onlineDevices.length ? (
                  onlineDevices.map((device) => (
                    <article key={device.instanceId}>
                      <strong>{liveClasses.find((item) => item.id === device.classId)?.name || '未绑定班级'}</strong>
                      <span>
                        {isDeviceInExam(device.status)
                          ? `${isDeviceExamPaused(device.status) ? '已暂停 · ' : ''}${device.currentExam} · ${device.currentSubject}`
                          : '在线待命'}
                      </span>
                      <code title={device.instanceId}>{device.instanceId}</code>
                      <small>
                        最近心跳：
                        {new Date(device.lastSeenAt).toLocaleString('zh-CN', {
                          hour12: false,
                        })}
                      </small>
                    </article>
                  ))
                ) : (
                  <p>暂无在线设备。</p>
                ))}
              {detailOpen === 'majors' &&
                (activeMajors.length ? (
                  activeMajors.map((major) => {
                    const enabledItems = major.items.filter((item) => item.enabled);
                    const nextItem = enabledItems
                      .filter((item) => new Date(item.endTime).getTime() >= now)
                      .sort(
                        (left, right) => new Date(left.startTime).getTime() - new Date(right.startTime).getTime(),
                      )[0];
                    return (
                      <article key={major.id}>
                        <strong>{major.name}</strong>
                        <span>
                          {enabledItems.length} 个启用科目{nextItem ? `· 下一场 ${nextItem.name}` : '· 全部已结束'}
                        </span>
                        <small>
                          {nextItem
                            ? `开始时间：${formatDetailTime(new Date(nextItem.startTime).getTime())}`
                            : '请在大型考试模块查看完整安排'}
                        </small>
                      </article>
                    );
                  })
                ) : (
                  <p>当前授权范围内暂无待执行的大型考试。</p>
                ))}
              {detailOpen === 'database' && (
                <>
                  <article>
                    <strong>{cloudDataLabel}</strong>
                    <span>{syncLabel}</span>
                    <small>
                      {scope.gradeIds.size} 个年级 · {scope.classIds.size} 个班级
                    </small>
                  </article>
                  {cloudOverviewError ? (
                    <p>{cloudOverviewError}</p>
                  ) : canReadAudit ? (
                    auditLoading ? (
                      <Skeleton variant="list" rows={2} />
                    ) : auditError ? (
                      <p>{auditError}</p>
                    ) : cloudChangeLogs.length ? (
                      cloudChangeLogs.map((log) => (
                        <article key={log.id}>
                          <strong title={log.action}>{cloudChangeLabel(log)}</strong>
                          <span>
                            {log.username || '系统'} · {formatDetailTime(log.createdAt)}
                          </span>
                          <small>{auditSecondaryText(log)}</small>
                        </article>
                      ))
                    ) : (
                      <p>暂未找到考试、班级或设置的云端改动记录。</p>
                    )
                  ) : (
                    <p>当前账号无权查看云端改动记录。</p>
                  )}
                </>
              )}
              {detailOpen === 'attention' &&
                (riskCount || auditLoading ? (
                  <>
                    {(deviceError ||
                      cloudOverviewError ||
                      auditError ||
                      devices.some((item) => item.revoked) ||
                      majorConflicts.length > 0) && (
                      <div className="overview-device-drawer__group">
                        <strong>错误提醒</strong>
                        {deviceError && (
                          <article>
                            <strong>设备状态读取异常</strong>
                            <span>{deviceError}</span>
                          </article>
                        )}
                        {cloudOverviewError && (
                          <article>
                            <strong>云端考试数据读取异常</strong>
                            <span>{cloudOverviewError}</span>
                          </article>
                        )}
                        {auditError && (
                          <article>
                            <strong>云端审计日志读取异常</strong>
                            <span>{auditError}</span>
                          </article>
                        )}
                        {devices
                          .filter((item) => item.revoked)
                          .map((device) => (
                            <article key={device.instanceId}>
                              <strong>设备已被撤销</strong>
                              <span>{device.instanceId}</span>
                              <small>该设备需要重新绑定后才能继续同步。</small>
                            </article>
                          ))}
                        {[...new Set(majorConflicts)].map((label) => (
                          <article key={label}>
                            <strong>大型考试时间冲突</strong>
                            <span>{label}</span>
                            <small>请核对考试时间与适用范围。</small>
                          </article>
                        ))}
                      </div>
                    )}
                    {loginFailureAlerts.length > 0 && (
                      <div className="overview-device-drawer__group">
                        <strong>登录失败预警</strong>
                        {loginFailureAlerts.map((alert) => (
                          <article key={alert.username}>
                            <strong>{alert.username}</strong>
                            <span>
                              连续失败 {alert.failureCount} 次 · {formatDetailTime(alert.latestFailureAt)}
                            </span>
                            <small>建议核实是否为异常登录尝试，必要时禁用账号或重置密码。</small>
                          </article>
                        ))}
                      </div>
                    )}
                    <div className="overview-device-drawer__group">
                      <strong>近期高风险操作</strong>
                      {auditLoading && !highRiskLogs.length ? (
                        <Skeleton variant="list" rows={3} />
                      ) : highRiskLogs.length ? (
                        highRiskLogs.map((log) => (
                          <article key={log.id}>
                            <strong>{highRiskLabel(log)}</strong>
                            <span>
                              {log.username || '系统'} · {formatDetailTime(log.createdAt)}
                            </span>
                            <small>
                              {auditDetailSummary(log.detail, log.resourceId || log.resourceType || '操作详情已记录')}
                            </small>
                          </article>
                        ))
                      ) : (
                        <p>暂无近期高风险操作。</p>
                      )}
                    </div>
                  </>
                ) : (
                  <p>当前没有错误提醒或高风险操作。</p>
                ))}
            </div>
            <footer>
              {detailOpen === 'online' || detailOpen === 'attention' ? (
                <a className="admin-btn" href={adminSectionUrl({ tab: 'devices' })}>
                  进入设备管理
                </a>
              ) : detailOpen === 'majors' ? (
                <a className="admin-btn" href={adminSectionUrl({ tab: 'exam', view: 'schedule' })}>
                  进入大型考试
                </a>
              ) : null}
            </footer>
          </aside>
        </AdminModalPortal>
      )}
    </main>
  );
}
