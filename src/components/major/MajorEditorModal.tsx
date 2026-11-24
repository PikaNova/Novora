import { useEffect } from 'react';
import type { ReactNode } from 'react';
import AdminModalPortal from '../AdminModalPortal';
import { AdminWorkflowClose } from '../AdminWizardSteps';
import { useBackdropDismiss } from '../../hooks/useBackdropDismiss';
import { hasOpenAppDialog } from '../../services/appDialog';

/**
 * 「分考试编辑器」的右侧编辑面板。
 *
 * 面板本体（`MajorTabPanel`）复用考试中心里的编辑视图；打开和关闭只改变本地 UI 状态，主路由不变。
 */
export default function MajorEditorModal({
  title,
  hint,
  nestedModalOpen,
  onClose,
  children,
}: {
  title: string;
  hint?: string;
  /**
   * 弹窗内部还会再开批量添加 / AI 导入 / 时间选择器 / 打印预览 / 确认框。
   * 它们开着时 Esc 与点遮罩都不能关这一层，否则用户会一次关掉两层。
   */
  nestedModalOpen: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const backdropProps = useBackdropDismiss();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      // 只关最上面那一层：弹窗内部的子弹窗、或确认框开着时，Esc 交给它们处理。
      if (event.key !== 'Escape' || nestedModalOpen || hasOpenAppDialog()) return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [nestedModalOpen, onClose]);

  const content = (
    <section className="admin-modal admin-modal--editor admin-side-panel" role="dialog" aria-modal="true">
      <div className="admin-editor-modal__head">
        <div className="admin-editor-modal__title">
          <strong>{title}</strong>
          {hint && <small>{hint}</small>}
        </div>
        <AdminWorkflowClose onClick={onClose} label="关闭考试编辑器" />
      </div>
      <div className="admin-editor-modal__body admin-editor-modal__body--workspace">{children}</div>
    </section>
  );
  return (
    <AdminModalPortal
      className="admin-modal-overlay admin-side-panel-overlay"
      aria-label="考试编辑器"
      {...backdropProps(onClose)}
    >
      {content}
    </AdminModalPortal>
  );
}
