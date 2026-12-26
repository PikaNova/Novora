// 提醒设置弹窗（内置状态提醒 + 自定义提醒）。状态与写入逻辑由 AdminPage/useAlertsSettings 持有。
import { useRef, useState } from 'react';
import type { HTMLAttributes } from 'react';
import { Bell, Plus, Trash2 } from 'lucide-react';
import Mascot from '../Mascot';
import AdminModalPortal from '../AdminModalPortal';
import InlineSelect from '../InlineSelect';
import { Switch } from '../settings/Switch';
import type { AlertsSettings, AlertState, CustomReminder } from '../../types';

export type BackdropProps2 = (
  onDismiss: () => void,
) => Pick<HTMLAttributes<HTMLDivElement>, 'onPointerDown' | 'onClick'>;

type CopyField = 'label' | 'title' | 'subtext' | 'hero';

const COPY_FIELDS: Array<{ key: CopyField; label: string }> = [
  { key: 'label', label: '状态标签' },
  { key: 'title', label: '主文案' },
  { key: 'subtext', label: '副提示' },
  { key: 'hero', label: '主视觉文字' },
];
const PLACEHOLDERS = [
  { value: '{subject}', label: '科目', example: '数学' },
  { value: '{start}', label: '开考时间', example: '09:00' },
  { value: '{end}', label: '结束时间', example: '10:30' },
  { value: '{next}', label: '下一科', example: '英语' },
  { value: '{nextTime}', label: '下一科时间', example: '10:45' },
];

// 内置提醒状态的展示顺序与触发时机说明
const ALERT_STATE_ORDER: AlertState[] = ['15min', '5min', 'start', 'end15', 'ended', 'next'];
const ALERT_STATE_META: Record<AlertState, { name: string; timing: string }> = {
  '15min': { name: '开考前 15 分钟', timing: '开考前 15 分钟' },
  '5min': { name: '开考前 5 分钟', timing: '开考前 5 分钟' },
  start: { name: '开考时刻', timing: '开考时' },
  end15: { name: '结束前 15 分钟', timing: '结束前 15 分钟' },
  ended: { name: '本场结束', timing: '本场结束时' },
  next: { name: '下一科提示', timing: '本场结束且存在下一场时' },
};
const TONE_OPTIONS: Array<{ value: AlertState; label: string }> = [
  { value: '15min', label: '黄橙·准备' },
  { value: '5min', label: '红色·紧急' },
  { value: 'start', label: '绿蓝·开始' },
  { value: 'end15', label: '黄橙·注意' },
  { value: 'ended', label: '冷调·结束' },
  { value: 'next', label: '紫蓝·下一科' },
];
const ANCHOR_OPTIONS: Array<{ value: CustomReminder['anchor']; label: string }> = [
  { value: 'beforeStart', label: '开考前' },
  { value: 'afterStart', label: '开考后' },
  { value: 'beforeEnd', label: '结束前' },
];

function fillPreview(text: string) {
  return PLACEHOLDERS.reduce((result, item) => result.split(item.value).join(item.example), text);
}

function reminderTiming(reminder: CustomReminder) {
  const anchor = ANCHOR_OPTIONS.find((item) => item.value === reminder.anchor)?.label ?? '开考前';
  return `${anchor} ${reminder.offsetMin} 分钟`;
}

export type AlertsSettingsModalProps = {
  alerts: AlertsSettings;
  setAlertsOpen: (open: boolean) => void;
  alertsSection: 'builtin' | 'custom';
  setAlertsSection: (section: 'builtin' | 'custom') => void;
  setAlertsEnabled: (enabled: boolean) => void;
  setAlertsDuration: (durationSec: number) => void;
  updateStateCfg: (state: AlertState, patch: Partial<AlertsSettings['states'][AlertState]>) => void;
  addCustomReminder: () => string;
  updateCustomReminder: (id: string, patch: Partial<CustomReminder>) => void;
  removeCustomReminder: (id: string) => void;
  resetAlerts: () => void;
  can: (permission: string) => boolean;
  backdropProps: BackdropProps2;
};

export function AlertsSettingsModal({
  alerts,
  setAlertsOpen,
  alertsSection,
  setAlertsSection,
  setAlertsEnabled,
  setAlertsDuration,
  updateStateCfg,
  addCustomReminder,
  updateCustomReminder,
  removeCustomReminder,
  resetAlerts,
  can,
  backdropProps,
}: AlertsSettingsModalProps) {
  const [selectedState, setSelectedState] = useState<AlertState>('15min');
  const [selectedCustomId, setSelectedCustomId] = useState('');
  const [activeTextField, setActiveTextField] = useState<CopyField | null>(null);
  const textRefs = useRef<Partial<Record<CopyField, HTMLTextAreaElement | null>>>({});
  const selectedCustom = alerts.custom.find((item) => item.id === selectedCustomId) ?? alerts.custom[0] ?? null;
  const canEdit = can('alerts.edit');

  const selectSection = (section: 'builtin' | 'custom') => {
    setActiveTextField(null);
    setAlertsSection(section);
  };

  const addReminder = () => {
    setSelectedCustomId(addCustomReminder());
    setActiveTextField(null);
  };

  const deleteReminder = (id: string) => {
    removeCustomReminder(id);
    if (selectedCustom?.id === id) {
      setSelectedCustomId(alerts.custom.find((item) => item.id !== id)?.id ?? '');
      setActiveTextField(null);
    }
  };

  const setCopyField = (field: CopyField, value: string) => {
    if (alertsSection === 'builtin') {
      updateStateCfg(selectedState, { [field]: value } as Partial<AlertsSettings['states'][AlertState]>);
    } else if (selectedCustom && field !== 'hero') {
      updateCustomReminder(selectedCustom.id, { [field]: value });
    }
  };

  const insertPlaceholder = (token: string) => {
    if (!activeTextField) return;
    const field = activeTextField;
    const input = textRefs.current[field];
    const currentValue =
      alertsSection === 'builtin'
        ? (alerts.states[selectedState][field] ?? '')
        : field === 'hero'
          ? ''
          : (selectedCustom?.[field] ?? '');
    const start = input?.selectionStart ?? currentValue.length;
    const end = input?.selectionEnd ?? start;
    setCopyField(field, `${currentValue.slice(0, start)}${token}${currentValue.slice(end)}`);
    requestAnimationFrame(() => {
      const currentInput = textRefs.current[field];
      currentInput?.focus();
      currentInput?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const currentCopy =
    alertsSection === 'builtin'
      ? alerts.states[selectedState]
      : selectedCustom
        ? { label: selectedCustom.label, title: selectedCustom.title, subtext: selectedCustom.subtext, hero: undefined }
        : null;
  const selectedName =
    alertsSection === 'builtin' ? ALERT_STATE_META[selectedState].name : (selectedCustom?.name ?? '自定义提醒');
  const selectedTiming =
    alertsSection === 'builtin'
      ? ALERT_STATE_META[selectedState].timing
      : selectedCustom
        ? reminderTiming(selectedCustom)
        : '添加提醒后设置触发时间';

  return (
    <AdminModalPortal className="admin-modal-overlay" {...backdropProps(() => setAlertsOpen(false))}>
      <div className="admin-modal admin-modal--wide admin-alerts" onClick={(e) => e.stopPropagation()}>
        <div className="admin-alerts__head">
          <h2 className="admin-modal__title" style={{ margin: 0 }}>
            <Bell size={19} />
            统一提醒管理
          </h2>
          <button className="admin-btn admin-btn--ghost" onClick={() => setAlertsOpen(false)}>
            关闭
          </button>
        </div>
        {!canEdit && <div className="admin-info-banner">当前账号只有查看权限，提醒设置不可修改。</div>}
        <p className="admin-alerts__lead">
          提醒风格跟随大屏设计。选择提醒项后可编辑文案；先点选输入框，再点变量按钮即可插入。
        </p>
        <fieldset className="admin-permission-modal" disabled={!canEdit}>
          <div className="admin-alerts__bar">
            <div className="admin-toggle-label">
              <Switch checked={alerts.enabled} ariaLabel="启用全屏提醒浮层" onChange={setAlertsEnabled} />
              <span>启用全屏提醒浮层</span>
            </div>
            <label className="admin-alerts__dur">
              默认停留时长
              <input
                className="set-input set-input--sm"
                type="number"
                inputMode="numeric"
                min={4}
                max={15}
                value={alerts.durationSec}
                onChange={(e) => setAlertsDuration(Math.min(15, Math.max(4, Number(e.target.value) || 8)))}
              />
              <span>秒</span>
            </label>
            <button type="button" className="admin-btn admin-btn--ghost" onClick={resetAlerts}>
              恢复默认文案
            </button>
          </div>
          <div className="admin-alerts__tabs" role="tablist" aria-label="提醒类型">
            <button
              type="button"
              role="tab"
              aria-selected={alertsSection === 'builtin'}
              className={alertsSection === 'builtin' ? 'is-active' : ''}
              onClick={() => selectSection('builtin')}
            >
              内置阶段提醒 <span>6</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={alertsSection === 'custom'}
              className={alertsSection === 'custom' ? 'is-active' : ''}
              onClick={() => selectSection('custom')}
            >
              自定义提醒 <span>{alerts.custom.length}</span>
            </button>
          </div>

          <div className="admin-alerts__workspace">
            <nav
              className="admin-alerts__list"
              aria-label={alertsSection === 'builtin' ? '内置阶段提醒' : '自定义提醒'}
            >
              <div className="admin-alerts__list-head">
                <span>{alertsSection === 'builtin' ? '选择提醒项' : '自定义列表'}</span>
                {alertsSection === 'custom' && (
                  <button
                    type="button"
                    className="admin-btn admin-btn--primary admin-alerts__add"
                    onClick={addReminder}
                  >
                    <Plus size={15} /> 添加
                  </button>
                )}
              </div>
              {alertsSection === 'builtin' ? (
                ALERT_STATE_ORDER.map((state) => {
                  const item = ALERT_STATE_META[state];
                  const config = alerts.states[state];
                  return (
                    <button
                      type="button"
                      key={state}
                      className={`admin-alerts__item${selectedState === state ? ' is-active' : ''}${config.enabled ? '' : ' is-off'}`}
                      aria-current={selectedState === state ? 'true' : undefined}
                      onClick={() => {
                        setSelectedState(state);
                        setActiveTextField(null);
                      }}
                    >
                      <span className="admin-alerts__item-dot" />
                      <span className="admin-alerts__item-copy">
                        <strong>{item.name}</strong>
                        <small>{item.timing}</small>
                      </span>
                    </button>
                  );
                })
              ) : alerts.custom.length > 0 ? (
                alerts.custom.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className={`admin-alerts__item${selectedCustom?.id === item.id ? ' is-active' : ''}${item.enabled ? '' : ' is-off'}`}
                    aria-current={selectedCustom?.id === item.id ? 'true' : undefined}
                    onClick={() => {
                      setSelectedCustomId(item.id);
                      setActiveTextField(null);
                    }}
                  >
                    <span className="admin-alerts__item-dot" />
                    <span className="admin-alerts__item-copy">
                      <strong>{item.name || '未命名提醒'}</strong>
                      <small>{reminderTiming(item)}</small>
                    </span>
                  </button>
                ))
              ) : (
                <p className="admin-alerts__list-empty">还没有自定义提醒，点“添加”创建。</p>
              )}
            </nav>

            <section className="admin-alerts__editor" aria-label={`${selectedName}设置`}>
              {currentCopy ? (
                <>
                  <div className="admin-alerts__editor-head">
                    <div>
                      <h3>{selectedName}</h3>
                      <p>{selectedTiming}</p>
                    </div>
                    <div className="admin-alerts__editor-actions">
                      {alertsSection === 'builtin' ? (
                        <div className="admin-alerts__enabled">
                          <Switch
                            checked={alerts.states[selectedState].enabled}
                            ariaLabel="启用此提醒"
                            onChange={(enabled) => updateStateCfg(selectedState, { enabled })}
                          />
                          <span>启用此提醒</span>
                        </div>
                      ) : selectedCustom ? (
                        <>
                          <div className="admin-alerts__enabled">
                            <Switch
                              checked={selectedCustom.enabled}
                              ariaLabel="启用此提醒"
                              onChange={(enabled) => updateCustomReminder(selectedCustom.id, { enabled })}
                            />
                            <span>启用此提醒</span>
                          </div>
                          <button
                            type="button"
                            className="admin-item-btn admin-item-btn--delete"
                            onClick={() => deleteReminder(selectedCustom.id)}
                          >
                            <Trash2 size={14} /> 删除
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {alertsSection === 'custom' && selectedCustom && (
                    <div className="admin-alerts__custom-settings">
                      <label>
                        提醒名称
                        <input
                          className="set-input"
                          value={selectedCustom.name}
                          onChange={(e) => updateCustomReminder(selectedCustom.id, { name: e.target.value })}
                        />
                      </label>
                      <label>
                        触发方式
                        <InlineSelect
                          className="set-input"
                          value={selectedCustom.anchor}
                          onChange={(value) =>
                            updateCustomReminder(selectedCustom.id, { anchor: value as CustomReminder['anchor'] })
                          }
                          options={ANCHOR_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                        />
                      </label>
                      <label>
                        提前 / 延后分钟
                        <input
                          className="set-input set-input--sm"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={600}
                          value={selectedCustom.offsetMin}
                          onChange={(e) =>
                            updateCustomReminder(selectedCustom.id, {
                              offsetMin: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                        />
                      </label>
                      <label>
                        配色
                        <InlineSelect
                          className="set-input"
                          value={selectedCustom.tone}
                          onChange={(value) => updateCustomReminder(selectedCustom.id, { tone: value as AlertState })}
                          options={TONE_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                        />
                      </label>
                    </div>
                  )}

                  <div className="admin-alerts__copy-head">
                    <h4>提醒文案</h4>
                    <span>点选变量插入到光标处</span>
                  </div>
                  <div className="admin-alerts__copy-fields">
                    {COPY_FIELDS.filter(
                      (field) =>
                        field.key !== 'hero' ||
                        (alertsSection === 'builtin' && (selectedState === 'start' || selectedState === 'ended')),
                    ).map(({ key, label }) => (
                      <label className="admin-alerts__copy-field" key={key}>
                        {label}
                        <textarea
                          className="set-input admin-alerts__textarea"
                          rows={key === 'subtext' ? 2 : 1}
                          value={currentCopy[key] ?? ''}
                          onFocus={() => setActiveTextField(key)}
                          onSelect={() => setActiveTextField(key)}
                          onChange={(e) => setCopyField(key, e.target.value)}
                          ref={(element) => {
                            textRefs.current[key] = element;
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="admin-alerts__tokens" aria-label="插入文案变量">
                    {PLACEHOLDERS.map((item) => (
                      <button
                        type="button"
                        key={item.value}
                        className="admin-alerts__token"
                        disabled={!activeTextField}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertPlaceholder(item.value)}
                        title={`插入 ${item.value}`}
                      >
                        <Plus size={12} /> {item.label}
                      </button>
                    ))}
                    <span>
                      {activeTextField
                        ? `插入到「${COPY_FIELDS.find((item) => item.key === activeTextField)?.label}」`
                        : '先点选一个文案输入框'}
                    </span>
                  </div>

                  <div className="admin-alerts__preview-wrap">
                    <div className="admin-alerts__copy-head">
                      <h4>文案预览</h4>
                      <span>仅预览文案，实际样式跟随大屏设计</span>
                    </div>
                    <div className="admin-alerts__preview">
                      <span className="admin-alerts__preview-label">{fillPreview(currentCopy.label)}</span>
                      <strong className="admin-alerts__preview-title">{fillPreview(currentCopy.title)}</strong>
                      {currentCopy.hero && (
                        <strong className="admin-alerts__preview-hero">{fillPreview(currentCopy.hero)}</strong>
                      )}
                      {currentCopy.subtext && <p>{fillPreview(currentCopy.subtext)}</p>}
                    </div>
                  </div>
                </>
              ) : (
                <div className="admin-alerts__no-selection">
                  <Mascot className="mascot-inline" size={30} alt="" />
                  <strong>先添加一条自定义提醒</strong>
                  <span>设置触发时间和文案后，可在此查看预览。</span>
                </div>
              )}
            </section>
          </div>
        </fieldset>
      </div>
    </AdminModalPortal>
  );
}
