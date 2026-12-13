import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  adminCan,
  getAdminUser,
  hasValidLocalToken,
  isLoginRequired,
  refreshAdminUser,
  type AdminUserContext,
} from '../services/examService';
import BatchPresetSettingsPanel from '../components/BatchPresetSettingsPanel';
import LoadingState from '../components/LoadingState';
import { APP_VERSION } from '../services/telemetry';
import '../styles/settings.css';
import AccessDenied from '../components/AccessDenied';
import AboutSection from '../components/settings/AboutSection';
import AnnouncementsSection from '../components/settings/AnnouncementsSection';
import TelemetrySection from '../components/settings/TelemetrySection';
import DeploymentSection from '../components/settings/DeploymentSection';
import SchoolInfoSection from '../components/settings/SchoolInfoSection';
import EmailServiceSection from '../components/settings/EmailServiceSection';
import WeeklyCalendarSection from '../components/settings/WeeklyCalendarSection';
import ScheduleRulesSection from '../components/settings/ScheduleRulesSection';
import SubjectTrackModeSection from '../components/settings/SubjectTrackModeSection';
import TimeSyncSection from '../components/settings/TimeSyncSection';
import AlertsAdvancedSection from '../components/settings/AlertsAdvancedSection';
import DataMaintenanceSection from '../components/settings/DataMaintenanceSection';
import SettingsRail, { type SettingsRailGroup } from '../components/settings/SettingsRail';
import { adminSectionUrl } from '../hooks/admin/adminRoutes';
import SettingsCollapsibleCard from '../components/settings/SettingsCollapsibleCard';
import RuntimeDashboard from '../components/settings/RuntimeDashboard';
import AuditDashboard from '../components/settings/AuditDashboard';
import { hasAllScope } from '../shared/permissionRules';
import { getAppSettings, updateExamSettings, APP_SETTINGS_CHANGED_EVENT } from '../utils/appSettings';
import { Switch } from '../components/settings/Switch';
import SystemStatusSection from '../components/settings/SystemStatusSection';
import PlatformUsageSection from '../components/settings/PlatformUsageSection';
import DiagnosticLogsSection from '../components/settings/DiagnosticLogsSection';
import BackupRestoreSection from '../components/settings/BackupRestoreSection';
import {
  Activity,
  ArrowLeft,
  DatabaseZap,
  Globe,
  Info,
  ListChecks,
  Mail,
  Megaphone,
  RadioTower,
  ScrollText,
  ShieldCheck,
} from 'lucide-react';
import { confirmDialog } from '../services/appDialog';
import { fetchDevicePairingSettings, updateDevicePairingSettings } from '../services/classBinding';
import { notify } from '../services/notify';

/** 设置分组只剩导航职责，具体权限在下面按分组判定；见 groups 计算。 */
type SettingsGroupId =
  'site' | 'announcements' | 'account' | 'exam' | 'runtime' | 'logs' | 'audit' | 'release' | 'maintenance' | 'about';

const ABOUT_GROUP: SettingsRailGroup = { id: 'about', label: '关于', icon: <Info size={16} /> };

export default function SettingsPage() {
  const navigate = useNavigate();
  const { group } = useParams<{ group?: string }>();
  // 已有本地令牌时立即展示页面，跳过鉴权网络往返（数据库在新加坡、服务器在美国，
  // 跨洲往返会造成数秒白屏）；无令牌时才等待是否需要登录的判断。
  const [authed, setAuthed] = useState(() => hasValidLocalToken());
  const [adminUser, setAdminUser] = useState<AdminUserContext | null>(() => getAdminUser());
  const [denied, setDenied] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [creationLockEnabled, setCreationLockEnabled] = useState(
    () => getAppSettings().exam.majorExamCreationLockEnabled === true,
  );
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pairingCodesEnabled, setPairingCodesEnabled] = useState(false);
  const [pairingMinutes, setPairingMinutes] = useState(10);
  const [pairingAllowReplacement, setPairingAllowReplacement] = useState(false);
  const [directBindingAllowReplacement, setDirectBindingAllowReplacement] = useState(false);
  const [pairingMinutesDraft, setPairingMinutesDraft] = useState('10');
  const [pairingSettingLoading, setPairingSettingLoading] = useState(true);
  const [pairingSettingBusy, setPairingSettingBusy] = useState(false);
  const onSettingsPendingChange = React.useCallback((pending: boolean) => setSettingsDirty(pending), []);
  const navigateSettings = async (path: string) => {
    if (
      settingsDirty &&
      !(await confirmDialog({
        title: '放弃未保存的修改？',
        message: '基础信息尚未保存。离开页面后，这些修改将丢失。',
        tone: 'warning',
        confirmLabel: '放弃并离开',
      }))
    )
      return;
    navigate(path);
  };
  useEffect(() => {
    void fetchDevicePairingSettings()
      .then((settings) => {
        setPairingCodesEnabled(settings.enabled);
        setPairingMinutes(settings.expiresInMinutes);
        setPairingAllowReplacement(settings.allowDeviceReplacement);
        setDirectBindingAllowReplacement(settings.allowDirectBindingReplacement);
        setPairingMinutesDraft(String(settings.expiresInMinutes));
      })
      .catch((error: unknown) => notify('error', error instanceof Error ? error.message : '无法读取设备配对设置'))
      .finally(() => setPairingSettingLoading(false));
  }, []);
  useEffect(() => {
    const refresh = () => setCreationLockEnabled(getAppSettings().exam.majorExamCreationLockEnabled === true);
    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, refresh);
  }, []);
  useEffect(() => {
    if (hasValidLocalToken()) {
      refreshAdminUser().then((user) => {
        if (!user) {
          navigate('/login?next=/settings', { replace: true });
          return;
        }
        if (user.mustChangePassword) {
          navigate(adminSectionUrl({ tab: 'users', extra: { password: '1' } }), { replace: true });
          return;
        }
        if (!adminCan('settings.read', user)) {
          setAdminUser(user);
          setAuthed(true);
          setDenied(true);
          return;
        }
        setAdminUser(user);
        setAuthed(true);
      });
      return;
    }
    isLoginRequired().then((required) => {
      if (!required) setAuthed(true);
      else navigate('/login?next=/settings', { replace: true });
    });
  }, [navigate]);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const canEditSettings = adminUser ? adminCan('settings.edit', adminUser) : !hasValidLocalToken();
  const canEditPresets = adminUser ? adminCan('majorBatch.preset_edit', adminUser) : !hasValidLocalToken();
  const canEditWeekly = adminUser ? adminCan('weekly.edit', adminUser) : !hasValidLocalToken();
  const canEditScheduleMode = adminUser ? adminCan('schedule.mode_edit', adminUser) : !hasValidLocalToken();
  const canEditConflictPolicy = adminUser ? adminCan('schedule.conflict_edit', adminUser) : !hasValidLocalToken();
  const canReadAlerts = adminUser ? adminCan('alerts.read', adminUser) : !hasValidLocalToken();
  const canEditAlerts = adminUser ? adminCan('alerts.edit', adminUser) : !hasValidLocalToken();
  const canEditSchool = adminUser ? adminCan('initialization.run', adminUser) : !hasValidLocalToken();
  const canResetDatabase = adminUser ? adminUser.permissions.includes('*') : !hasValidLocalToken();
  const canReadDiagnostics = adminUser ? adminCan('diagnostics.read', adminUser) : !hasValidLocalToken();
  const canReadRuntime = !!adminUser && canReadDiagnostics && hasAllScope(adminUser);
  const canReadAudit = !!adminUser && adminCan('audit.read', adminUser);
  const canExportRuntime = !!adminUser && adminCan('diagnostics.download', adminUser);
  const canUploadDiagnostics = adminUser ? adminCan('diagnostics.upload', adminUser) : !hasValidLocalToken();
  const canEditDiagnostics = adminUser ? adminCan('diagnostics.settings', adminUser) : !hasValidLocalToken();
  const hasAnyEditable =
    canEditSettings ||
    canEditPresets ||
    canEditWeekly ||
    canEditScheduleMode ||
    canEditConflictPolicy ||
    canEditAlerts ||
    canEditSchool ||
    canResetDatabase;

  // 分组重排：把原来错位的「系统状态 / 诊断日志 / 版本与更新」放回语义正确的位置，
  // 只展示当前账号有内容可看的分组；about 固定在左栏底部。
  const groups = useMemo<SettingsRailGroup[]>(() => {
    const list: SettingsRailGroup[] = [
      { id: 'site', label: '基础信息', icon: <Globe size={16} /> },
      { id: 'announcements', label: '公告', icon: <Megaphone size={16} /> },
    ];
    if (canEditSettings || canResetDatabase)
      list.push({ id: 'account', label: '账号与安全', icon: <Mail size={16} /> });
    if (canEditWeekly || canEditSettings || canEditPresets || canEditScheduleMode || canEditConflictPolicy)
      list.push({ id: 'exam', label: '考试与排课', icon: <ListChecks size={16} /> });
    if (canEditSettings || canReadAlerts || canResetDatabase || canReadDiagnostics)
      list.push({ id: 'runtime', label: '运行与诊断', icon: <Activity size={16} /> });
    if (canReadRuntime) list.push({ id: 'logs', label: '运行日志', icon: <ScrollText size={16} /> });
    if (canReadAudit) list.push({ id: 'audit', label: '审计日志', icon: <ShieldCheck size={16} /> });
    if (canEditSettings) list.push({ id: 'release', label: '版本与更新', icon: <RadioTower size={16} /> });
    if (canResetDatabase) list.push({ id: 'maintenance', label: '数据与维护', icon: <DatabaseZap size={16} /> });
    return list;
  }, [
    canEditSettings,
    canResetDatabase,
    canEditWeekly,
    canEditPresets,
    canEditScheduleMode,
    canEditConflictPolicy,
    canReadAlerts,
    canReadDiagnostics,
    canReadRuntime,
    canReadAudit,
  ]);
  const availableGroups = useMemo(() => [...groups.map((item) => item.id), ABOUT_GROUP.id], [groups]);
  const activeGroup = (group ?? '') as SettingsGroupId;

  if (activeGroup === ('school' as SettingsGroupId)) return <Navigate to="/settings/site" replace />;

  if (!authed) return <LoadingState kind="auth" title="正在获取权限" message="正在确认系统设置权限…" />;
  if (denied) return <AccessDenied moduleName="系统设置" onBack={() => navigate('/admin')} />;
  // 无分组、分组不存在、或该分组对当前账号不可见时，回落到第一个可用分组。
  if (!availableGroups.includes(activeGroup)) {
    return <Navigate to={`/settings/${availableGroups[0]}`} replace />;
  }

  return (
    <div className={'set-page set-page--shell' + (scrolled ? ' is-scrolled' : '')}>
      <header className="set-header">
        <div className="set-header__left">
          <button className="set-back" onClick={() => void navigateSettings('/admin')}>
            <ArrowLeft aria-hidden="true" />
            返回管理
          </button>
          <h1 className="set-title">系统设置</h1>
        </div>
        <span className="set-version">v{APP_VERSION}</span>
      </header>

      <div className="set-workspace">
        <SettingsRail
          groups={groups}
          footer={ABOUT_GROUP}
          active={activeGroup}
          onSelect={(id) => void navigateSettings(`/settings/${id}`)}
        />
        <div className="set-content">
          {activeGroup !== 'logs' && activeGroup !== 'audit' && !hasAnyEditable && (
            <div className="set-note set-note--warn">
              当前账号没有可修改的系统设置项，以下仅保留“我的账户/关于”等个人与只读板块。
            </div>
          )}
          {activeGroup !== 'logs' && activeGroup !== 'audit' && !canEditSettings && (
            <div className="set-note set-note--warn">
              当前账号只能修改已授权的系统设置项，其余全局设置保持只读。如需修改登录密码，请前往“用户与权限”。
            </div>
          )}
          {activeGroup !== 'logs' && activeGroup !== 'audit' && (
            <div className="set-note set-note--local-hint">
              显示风格、动效与字体属于本机偏好，请前往
              <Link
                to="/local-settings"
                onClick={(event) => {
                  event.preventDefault();
                  void navigateSettings('/local-settings');
                }}
              >
                本地设置
              </Link>
              调整。
            </div>
          )}
          {activeGroup === 'site' && (
            <SchoolInfoSection canEditSchool={canEditSchool} onPendingChange={onSettingsPendingChange} />
          )}
          {activeGroup === 'announcements' && (
            <section id="set-group-announcements" className="set-group" data-group="announcements">
              <h2 className="set-group__title">公告</h2>
              <div className="set-group__body">
                <AnnouncementsSection />
              </div>
            </section>
          )}

          {activeGroup === 'account' && (
            <section id="set-group-account" className="set-group" data-group="account">
              <h2 className="set-group__title">登录与账号</h2>
              <div className="set-group__body">
                {(canEditSettings || canResetDatabase) && (
                  <EmailServiceSection canEditSettings={canEditSettings} canEditPolicy={canResetDatabase} />
                )}
              </div>
            </section>
          )}

          {activeGroup === 'exam' && (
            <section id="set-group-exam" className="set-group" data-group="exam">
              <h2 className="set-group__title">考试与排课</h2>
              <div className="set-group__body">
                <ScheduleRulesSection
                  canEditScheduleMode={canEditScheduleMode}
                  canEditConflictPolicy={canEditConflictPolicy}
                />
                {canEditWeekly && <WeeklyCalendarSection canEditWeekly={canEditWeekly} adminUser={adminUser} />}
                {canEditSettings && (
                  <section className="set-card">
                    <div className="set-card__head">
                      <h2 className="set-card__title">大型考试期间创建控制</h2>
                    </div>
                    <p className="set-card__lead">
                      开启后，大型考试进行中会锁定新建周测和临时考试，并自动结束本机正在运行的临时考试；已有周测计划仍保留。关闭后沿用当前自动调度规则。
                    </p>
                    <p className="set-note">
                      适用于高考、期中/期末考试、统一测评等需要临时冻结新增安排的场景，避免临时创建的考试干扰当前考务。此设置只影响创建入口，不影响已有安排的查看；大型考试结束后自动恢复创建。
                    </p>
                    <div className="set-row">
                      <label className="set-label">启用大型考试创建锁定</label>
                      <Switch
                        checked={creationLockEnabled}
                        disabled={!canEditSettings}
                        onChange={(value) => {
                          setCreationLockEnabled(value);
                          updateExamSettings({ majorExamCreationLockEnabled: value });
                        }}
                      />
                    </div>
                    <p className="set-note" aria-live="polite">
                      当前状态：{creationLockEnabled ? '大型考试期间锁定创建' : '仅按原有自动调度规则运行'}
                    </p>
                  </section>
                )}
                {(canEditSettings || pairingCodesEnabled) && (
                  <section className="set-card set-card--device-pairing">
                    <div className="set-row">
                      <div className="set-card--device-pairing__copy">
                        <h2 className="set-card__title">教室设备配对</h2>
                        <p className="set-note">
                          开启后在班级管理中批量生成配对码；关闭后教室端恢复选择班级绑定，未使用的码立即失效。
                        </p>
                      </div>
                      <div className="set-inline-actions">
                        <span className="set-card--device-pairing__status" aria-live="polite">
                          {pairingSettingLoading
                            ? '读取中…'
                            : pairingSettingBusy
                              ? '保存中…'
                              : pairingCodesEnabled
                                ? '已开启'
                                : '已关闭'}
                        </span>
                        <Switch
                          checked={pairingCodesEnabled}
                          disabled={!canEditSettings || pairingSettingLoading || pairingSettingBusy}
                          ariaLabel="启用一次性设备配对码"
                          onChange={async (enabled) => {
                            setPairingSettingBusy(true);
                            try {
                              const settings = await updateDevicePairingSettings({
                                enabled,
                                expiresInMinutes: pairingMinutes,
                              });
                              setPairingCodesEnabled(settings.enabled);
                              notify('success', enabled ? '已启用设备配对码' : '已关闭设备配对码');
                            } catch (error) {
                              notify('error', error instanceof Error ? error.message : '保存设备配对设置失败');
                            } finally {
                              setPairingSettingBusy(false);
                            }
                          }}
                        />
                      </div>
                    </div>
                    <div className="set-row">
                      <div className="set-card--device-pairing__copy">
                        <label className="set-label">允许配对码替换已绑定设备</label>
                        <p className="set-note">
                          开启后，新设备使用有效配对码时自动撤销旧设备及关联插件；每个班级仍只保留一台有效考试端。关闭时需要管理员先处理旧绑定。
                        </p>
                      </div>
                      <Switch
                        checked={pairingAllowReplacement}
                        ariaLabel="允许配对码替换已绑定设备"
                        disabled={!canEditSettings || pairingSettingLoading || pairingSettingBusy}
                        onChange={async (allowDeviceReplacement) => {
                          setPairingSettingBusy(true);
                          try {
                            const settings = await updateDevicePairingSettings({
                              enabled: pairingCodesEnabled,
                              expiresInMinutes: pairingMinutes,
                              allowDeviceReplacement,
                            });
                            setPairingAllowReplacement(settings.allowDeviceReplacement);
                            notify(
                              'success',
                              settings.allowDeviceReplacement ? '已允许配对码替换旧设备' : '已关闭配对码替换旧设备',
                            );
                          } catch (cause) {
                            notify('error', cause instanceof Error ? cause.message : '保存失败');
                          } finally {
                            setPairingSettingBusy(false);
                          }
                        }}
                      />
                    </div>
                    <div className="set-row">
                      <div className="set-card--device-pairing__copy">
                        <label className="set-label">允许直接选择班级替换已绑定设备</label>
                        <p className="set-note">
                          开启后，教室端直接选择已有考试端的班级时自动撤销旧设备及关联插件；每个班级仍只保留一台有效考试端。关闭时需要管理员先处理旧绑定。
                        </p>
                      </div>
                      <Switch
                        checked={directBindingAllowReplacement}
                        ariaLabel="允许直接选择班级替换已绑定设备"
                        disabled={!canEditSettings || pairingSettingLoading || pairingSettingBusy}
                        onChange={async (allowDirectBindingReplacement) => {
                          setPairingSettingBusy(true);
                          try {
                            const settings = await updateDevicePairingSettings({
                              enabled: pairingCodesEnabled,
                              expiresInMinutes: pairingMinutes,
                              allowDirectBindingReplacement,
                            });
                            setDirectBindingAllowReplacement(settings.allowDirectBindingReplacement);
                            notify(
                              'success',
                              settings.allowDirectBindingReplacement
                                ? '已允许直接选择班级替换旧设备'
                                : '已关闭直接选择班级替换旧设备',
                            );
                          } catch (cause) {
                            notify('error', cause instanceof Error ? cause.message : '保存失败');
                          } finally {
                            setPairingSettingBusy(false);
                          }
                        }}
                      />
                    </div>
                    <div className="set-row">
                      <label className="set-label" htmlFor="pairing-code-minutes">
                        新配对码有效期
                      </label>
                      <div className="set-inline-actions">
                        <input
                          id="pairing-code-minutes"
                          className="set-input set-input--sm"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={1440}
                          step={1}
                          value={pairingMinutesDraft}
                          disabled={!canEditSettings || pairingSettingLoading || pairingSettingBusy}
                          onChange={(event) => setPairingMinutesDraft(event.target.value)}
                        />
                        <span className="set-note">分钟</span>
                        <button
                          type="button"
                          className="set-btn set-btn--ghost"
                          disabled={
                            !canEditSettings ||
                            pairingSettingLoading ||
                            pairingSettingBusy ||
                            pairingMinutesDraft === String(pairingMinutes)
                          }
                          onClick={async () => {
                            const minutes = Number(pairingMinutesDraft);
                            if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
                              notify('error', '有效期需为 1–1440 分钟的整数');
                              return;
                            }
                            setPairingSettingBusy(true);
                            try {
                              const settings = await updateDevicePairingSettings({
                                enabled: pairingCodesEnabled,
                                expiresInMinutes: minutes,
                              });
                              setPairingMinutes(settings.expiresInMinutes);
                              setPairingMinutesDraft(String(settings.expiresInMinutes));
                              notify('success', '已更新配对码有效期，对新生成的码生效');
                            } catch (cause) {
                              notify('error', cause instanceof Error ? cause.message : '保存失败');
                            } finally {
                              setPairingSettingBusy(false);
                            }
                          }}
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  </section>
                )}
                {canEditSettings && <SubjectTrackModeSection canEditSettings={canEditSettings} />}

                {/* ―― 批量添加分考试预设 ―― */}
                {canEditPresets && (
                  <section className="set-card">
                    <h2 className="set-card__title">
                      <ListChecks size={18} />
                      批量添加分考试预设
                    </h2>
                    <p className="set-note">
                      管理批量添加分考试时可复用的常用科目组和常用时间组，与批量添加弹窗中的设置共享，可在此新建、排序或删除。
                    </p>
                    <BatchPresetSettingsPanel canEdit={canEditPresets} />
                  </section>
                )}
              </div>
            </section>
          )}

          {activeGroup === 'runtime' && (
            <section id="set-group-runtime" className="set-group" data-group="runtime">
              <h2 className="set-group__title">运行与诊断</h2>
              <div className="set-group__body">
                {canEditSettings && <TimeSyncSection canEditSettings={canEditSettings} />}
                {canEditAlerts ? (
                  <AlertsAdvancedSection
                    canReadAlerts={canReadAlerts}
                    canEditAlerts={canEditAlerts}
                    canEditSettings={canEditSettings}
                  />
                ) : null}
                {canResetDatabase && <PlatformUsageSection />}
                <DiagnosticLogsSection
                  canRead={canReadDiagnostics}
                  canUpload={canUploadDiagnostics}
                  canEdit={canEditDiagnostics}
                />
                {canEditSettings && (
                  <SettingsCollapsibleCard
                    storageKey="novora_set_collapse_telemetry"
                    title="使用遥测"
                    icon={<RadioTower size={18} />}
                  >
                    <TelemetrySection canEditSettings={canEditSettings} />
                  </SettingsCollapsibleCard>
                )}
              </div>
            </section>
          )}

          {activeGroup === 'logs' && canReadRuntime && (
            <section id="set-group-logs" className="set-group" data-group="logs">
              <RuntimeDashboard canExport={canExportRuntime} canSystem={canResetDatabase} />
            </section>
          )}

          {activeGroup === 'audit' && canReadAudit && <AuditDashboard />}

          {activeGroup === 'release' && (
            <section id="set-group-release" className="set-group" data-group="release">
              <h2 className="set-group__title">版本与更新</h2>
              <div className="set-group__body">
                <DeploymentSection adminUser={adminUser} />
              </div>
            </section>
          )}

          {activeGroup === 'maintenance' && canResetDatabase && (
            <section id="set-group-maintenance" className="set-group" data-group="maintenance">
              <h2 className="set-group__title">数据与维护</h2>
              <div className="set-group__body">
                {adminUser?.roleId === 'super_admin' &&
                  adminUser.permissions.includes('*') &&
                  adminUser.scopes.some((scope) => scope.type === 'all') &&
                  !adminUser.mustChangePassword && (
                    <BackupRestoreSection
                      onRestored={() => window.location.replace('/login?next=/settings/maintenance')}
                    />
                  )}
                <SettingsCollapsibleCard
                  storageKey="novora_set_collapse_maintenance"
                  title="数据维护"
                  icon={<DatabaseZap size={18} />}
                  badge="危险操作"
                  danger
                >
                  <DataMaintenanceSection canResetDatabase={canResetDatabase} />
                </SettingsCollapsibleCard>
              </div>
            </section>
          )}

          {/* ―― 关于：从正文移出，改由左栏底部入口进入 ―― */}
          {activeGroup === 'about' && <AboutSection />}
        </div>
      </div>
    </div>
  );
}
