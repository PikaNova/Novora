// 大型考试新建/重命名向导弹窗（含 AI 导入引导）。状态与提交逻辑由 AdminPage 持有。
import type { HTMLAttributes, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import AdminModalPortal from '../AdminModalPortal';
import AdminWizardSteps, { AdminWorkflowClose } from '../AdminWizardSteps';
import HelpTip from '../HelpTip';
import InlineSelect from '../InlineSelect';
import { fmtLocal } from '../../hooks/admin/adminPageUtils';
import { formatDateTimeInZone } from '../../utils/zonedTime';
import type { ExamItem } from '../../types';
import type { SchoolGrade } from '../../types/school';
import type { MajorModal } from '../../hooks/admin/useMajorScheduleActions';
import { fetchExamRecordPrecheck } from '../../services/examRecords';

export type BackdropProps = (
  onDismiss: () => void,
) => Pick<HTMLAttributes<HTMLDivElement>, 'onPointerDown' | 'onClick'>;

export type MajorModalWizardProps = {
  majorModal: NonNullable<MajorModal>;
  setMajorModal: React.Dispatch<React.SetStateAction<MajorModal>>;
  majorModalStep: number;
  setMajorModalStep: React.Dispatch<React.SetStateAction<number>>;
  majorError: string;
  setMajorError: (message: string) => void;
  visibleGrades: SchoolGrade[];
  hasAllScope: boolean;
  backdropProps: BackdropProps;
  commitMajorModal: (onContinueToImport: () => void) => string | null;
  setImportOpen: (open: boolean) => void;
  /** 第 2/3 步：当前草稿的科目与考试窗口。 */
  items: ExamItem[];
  windowStart: number | null;
  windowEnd: number | null;
  canManageItems: boolean;
  onToggleItem: (id: string, enabled: boolean) => void;
  onRemoveItem: (item: ExamItem) => void;
  onOpenBatchAdd: () => void;
  onOpenEditor: () => void;
  /** 第 1 步「创建并继续」：先把草稿写下来，再进入科目编辑。 */
  onCreateAndContinue: () => void;
  publishBusy: boolean;
  /** 第 3 步：完成（存为草稿）或保存并发布。 */
  onFinish: (publish: boolean) => void;
  /**
   * 关闭向导。由上层决定要不要对「还没填科目的草稿」追问保留 / 丢弃，
   * 所以这里不直接 setMajorModal(null)；没传时退回直接关闭。
   */
  onClose?: () => void;
  /** 当前草稿的记录 id：第 3 步用它做发布前检查（设备在线情况，仅提示）。 */
  recordId?: string;
  /** 第 2 步承载的完整大型考试编辑器。 */
  editorContent?: ReactNode;
  /** 从编辑器打开考试设置后，保存完成时回到编辑器面板。 */
  onCommitComplete?: () => void;
};

export function MajorModalWizard({
  majorModal,
  setMajorModal,
  majorModalStep,
  setMajorModalStep,
  majorError,
  setMajorError,
  visibleGrades,
  hasAllScope,
  backdropProps,
  commitMajorModal,
  setImportOpen,
  items,
  windowStart,
  windowEnd,
  canManageItems,
  onToggleItem,
  onRemoveItem,
  onOpenBatchAdd,
  onOpenEditor,
  onCreateAndContinue,
  publishBusy,
  onFinish,
  onClose,
  recordId,
  editorContent,
  onCommitComplete,
}: MajorModalWizardProps) {
  const closeModal = onClose ?? (() => setMajorModal(null));
  // 发布前检查（T-286-01）：只提示设备在线情况，不阻断发布。
  const [precheckWarnings, setPrecheckWarnings] = useState<string[]>([]);
  useEffect(() => {
    if (majorModalStep !== 3 || !recordId) {
      setPrecheckWarnings([]);
      return;
    }
    let active = true;
    void fetchExamRecordPrecheck(recordId)
      .then((result) => {
        if (active) setPrecheckWarnings(result.warnings);
      })
      .catch(() => {
        if (active) setPrecheckWarnings([]);
      });
    return () => {
      active = false;
    };
  }, [majorModalStep, recordId]);

  const isAddFlow = majorModal.mode === 'add' && majorModal.next !== 'import';
  const enabledItems = items.filter((item) => item.enabled);
  const timedItems = enabledItems.filter((item) => item.startTime && item.endTime);
  const missingTime = enabledItems.length - timedItems.length;
  const canPublish = enabledItems.length > 0 && missingTime === 0 && windowStart != null && windowEnd != null;
  // Keep persisted step values for draft recovery while presenting three pages.
  const visibleStep = majorModalStep === 3 ? 2 : majorModalStep === 2 ? 1 : 0;

  const isEditorStep = majorModalStep === 2 && Boolean(editorContent);
  const flowSize = isEditorStep ? 'admin-major-flow--editor' : 'admin-major-flow--compact';
  const shell = (
    <div className="admin-modal admin-modal--workflow admin-major-flow-panel" onClick={(e) => e.stopPropagation()}>
      <h2 className="admin-modal__title admin-workflow-head" key={`workflow-head-${majorModalStep}`}>
        {majorModal.next === 'import' ? '先填写考试标题' : majorModal.mode === 'add' ? '新建大型考试' : '大型考试设置'}
      </h2>
      <AdminWorkflowClose
        onClick={() => {
          closeModal();
          setMajorError('');
        }}
      />
      <div className="admin-workflow-layout admin-major-flow-layout">
        <div
          className={`admin-workflow-content${majorModalStep === 2 && editorContent ? ' admin-workflow-content--editor' : ''}`}
          key={majorModalStep}
        >
          {majorModalStep === 0 && (
            <div className="admin-workflow-pane admin-workflow-pane--two-column">
              {majorModal.next === 'import' && (
                <p className="admin-modal__body admin-workflow-pane__intro">
                  当前年级还没有大型考试。先填写标题，创建后将生成对应的 AI 识图提示词。
                </p>
              )}
              <label className="admin-label">
                考试名称
                <input
                  className="admin-input"
                  autoFocus
                  value={majorModal.name}
                  onChange={(e) => setMajorModal((p) => p && { ...p, name: e.target.value })}
                  placeholder="如：2026年高考 / 高三一模"
                />
              </label>
              <label className="admin-label">
                <span className="with-help-tip">
                  适用范围
                  <HelpTip title="适用范围">默认归属当前年级；全校统一考试会出现在所有年级绑定设备上。</HelpTip>
                </span>
                <InlineSelect
                  className="admin-input"
                  value={majorModal.targetGradeIds.length ? majorModal.targetGradeIds[0] : 'all'}
                  onChange={(value) =>
                    setMajorModal((p) => p && { ...p, targetGradeIds: value === 'all' ? [] : [value] })
                  }
                  options={[
                    ...(hasAllScope ? [{ value: 'all', label: '全校统一' }] : []),
                    ...visibleGrades.map((grade) => ({ value: grade.id, label: grade.name })),
                  ]}
                />
              </label>
              <div className="admin-workflow-review admin-workflow-overview">
                <strong className="admin-workflow-overview__title">考试概览</strong>
                <span>
                  考试名称<strong>{majorModal.name}</strong>
                </span>
                <span>
                  显示范围
                  <strong>
                    {majorModal.targetGradeIds.length
                      ? visibleGrades.find((grade) => grade.id === majorModal.targetGradeIds[0])?.name || '指定年级'
                      : '全校统一'}
                  </strong>
                </span>
              </div>
              <p className="admin-major-card__hint admin-workflow-pane__hint">
                后台切换考试只改变编辑对象，不会覆盖大屏；客户端按绑定年级自动匹配。
              </p>
            </div>
          )}
          {majorModalStep === 2 &&
            (editorContent ? (
              <div className="admin-workflow-editor-panel admin-workflow-editor-panel--workspace">
                <p className="admin-workflow-editor-panel__intro">
                  草稿已创建。请在下面完成科目与时间，批量添加、AI / JSON 导入和删除确认会在需要时打开弹窗。
                </p>
                {editorContent}
              </div>
            ) : (
              <div className="admin-workflow-pane">
                <div className="major-wizard-actions">
                  <button className="admin-btn" type="button" disabled={!canManageItems} onClick={onOpenEditor}>
                    + 添加科目（打开编辑器）
                  </button>
                  <button className="admin-btn" type="button" onClick={onOpenBatchAdd} disabled={!canManageItems}>
                    批量添加分考试
                  </button>
                  <button
                    className="admin-btn"
                    type="button"
                    onClick={() => setImportOpen(true)}
                    disabled={!canManageItems}
                  >
                    AI 识图 / JSON 导入
                  </button>
                  <button className="admin-btn admin-btn--ghost" type="button" onClick={onOpenEditor}>
                    去编辑器逐项调整
                  </button>
                </div>
                {items.length === 0 ? (
                  <p className="admin-modal__body">
                    还没有科目。可以「批量添加分考试」，或到编辑器里用 AI 识图 / JSON 导入一次灌入整张表。
                  </p>
                ) : (
                  <ul className="major-wizard-items">
                    {items.map((item) => (
                      <li key={item.id}>
                        <strong>{item.name}</strong>
                        <span>
                          {item.startTime && item.endTime
                            ? `${fmtLocal(item.startTime)} - ${fmtLocal(item.endTime)}`
                            : '未设时间'}
                        </span>
                        <label className="major-wizard-items__toggle">
                          <input
                            type="checkbox"
                            checked={item.enabled}
                            disabled={!canManageItems}
                            onChange={(event) => onToggleItem(item.id, event.target.checked)}
                          />
                          启用
                        </label>
                        <button
                          className="admin-btn admin-btn--ghost"
                          type="button"
                          onClick={onOpenEditor}
                          title="在编辑器里改这场科目的时间"
                        >
                          改时间
                        </button>
                        <button
                          className="admin-btn admin-btn--danger"
                          type="button"
                          disabled={!canManageItems}
                          onClick={() => onRemoveItem(item)}
                        >
                          删除
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="admin-workflow-review">
                  <span>
                    启用科目<strong>{enabledItems.length} 科</strong>
                  </span>
                  <span>
                    考试窗口
                    <strong>
                      {windowStart != null && windowEnd != null
                        ? `${formatDateTimeInZone(windowStart)} → ${formatDateTimeInZone(windowEnd)}`
                        : '待科目时间'}
                    </strong>
                  </span>
                </div>
                {missingTime > 0 && (
                  <p className="admin-error">还有 {missingTime} 个启用科目没有完整时间，补齐后才能发布。</p>
                )}
              </div>
            ))}
          {majorModalStep === 3 && (
            <div className="admin-workflow-pane">
              <ul className="major-wizard-checklist">
                <li className={majorModal.name.trim() ? 'is-ok' : 'is-bad'}>
                  考试名称：{majorModal.name.trim() || '未填写'}
                </li>
                <li className={majorModal.targetGradeIds.length || hasAllScope ? 'is-ok' : 'is-bad'}>
                  适用范围：
                  {majorModal.targetGradeIds.length
                    ? visibleGrades.find((grade) => grade.id === majorModal.targetGradeIds[0])?.name || '指定年级'
                    : '全校统一'}
                </li>
                <li className={enabledItems.length > 0 ? 'is-ok' : 'is-bad'}>
                  启用科目：{enabledItems.length} 科{enabledItems.length === 0 ? '（至少 1 科）' : ''}
                </li>
                <li className={missingTime === 0 && enabledItems.length > 0 ? 'is-ok' : 'is-bad'}>
                  科目时间：
                  {enabledItems.length === 0
                    ? '无启用科目'
                    : missingTime === 0
                      ? '完整'
                      : `${missingTime} 科缺少起止时间`}
                </li>
                <li className={windowStart != null && windowEnd != null ? 'is-ok' : 'is-bad'}>
                  考试窗口：
                  {windowStart != null && windowEnd != null
                    ? `${formatDateTimeInZone(windowStart)} → ${formatDateTimeInZone(windowEnd)}`
                    : '无法计算（缺科目时间）'}
                </li>
                {precheckWarnings.map((warning) => (
                  <li key={warning} className="is-warn">
                    设备在线：{warning}（可以直接发布，设备上线后会收到）
                  </li>
                ))}
              </ul>
              <p className="admin-modal__body">
                当前考试会保存在「考试安排」的草稿区；点击「保存并发布」后，会立刻下发到对应范围的教室大屏。
              </p>
            </div>
          )}
        </div>
      </div>
      {majorError && <div className="admin-error">{majorError}</div>}
      <div className="admin-modal__actions" key={`workflow-actions-${majorModalStep}`}>
        <button
          className="admin-btn"
          onClick={() => {
            if (majorModalStep === 3) setMajorModalStep(2);
            else if (majorModalStep === 2) setMajorModalStep(0);
            else {
              closeModal();
              setMajorError('');
            }
          }}
          disabled={publishBusy}
        >
          {majorModalStep ? '上一步' : '取消'}
        </button>
        {majorModalStep === 0 ? (
          <button
            className="admin-btn admin-btn--primary admin-workflow-actions-spacer"
            onClick={() => {
              if (!majorModal.name.trim()) {
                setMajorError('请输入大型考试名称');
                return;
              }
              setMajorError('');
              if (isAddFlow) onCreateAndContinue();
              else {
                const committed = commitMajorModal(() => setImportOpen(true));
                if (committed && majorModal.mode === 'rename') onCommitComplete?.();
              }
            }}
          >
            {isAddFlow ? '创建并继续' : majorModal.next === 'import' ? '创建并继续导入' : '确认保存'}
          </button>
        ) : majorModalStep === 2 ? (
          <button
            className="admin-btn admin-btn--primary admin-workflow-actions-spacer"
            onClick={() => setMajorModalStep(3)}
          >
            下一步
          </button>
        ) : (
          <button
            className="admin-btn admin-btn--primary admin-workflow-actions-spacer"
            type="button"
            disabled={!canPublish || publishBusy}
            title={canPublish ? undefined : '补齐科目与时间后才能发布'}
            onClick={() => onFinish(true)}
          >
            {publishBusy ? '正在发布…' : '保存并发布'}
          </button>
        )}
      </div>
    </div>
  );
  return (
    <AdminModalPortal
      className={`admin-modal-overlay admin-major-flow-overlay ${flowSize}`}
      role="dialog"
      aria-modal="true"
      aria-label={majorModal.mode === 'add' ? '新建大型考试' : '大型考试设置'}
      {...backdropProps(closeModal)}
    >
      <div className="admin-major-flow-progress" key={`workflow-progress-${visibleStep}`}>
        <AdminWizardSteps
          active={visibleStep}
          steps={
            isAddFlow
              ? [
                  { label: '基本信息', hint: '名称与适用范围' },
                  { label: '科目安排', hint: '按日期设置时间' },
                  { label: '确认发布', hint: '检查后保存或发布' },
                ]
              : [{ label: '基本信息', hint: '名称与适用范围' }]
          }
          summary={
            <>
              <span>大型考试</span>
              <strong>{majorModal.name || '尚未命名'}</strong>
              <span>
                {majorModal.targetGradeIds.length
                  ? visibleGrades.find((grade) => grade.id === majorModal.targetGradeIds[0])?.name || '指定年级'
                  : '全校统一'}
              </span>
            </>
          }
        />
      </div>
      {shell}
    </AdminModalPortal>
  );
}
