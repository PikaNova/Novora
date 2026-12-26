import { useState } from 'react';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { setupManagedDevice } from '../services/classBinding';
import { notify } from '../services/notify';
import { classDisplayName } from '../utils/classSettings';
import InlineSelect from './InlineSelect';
import '../styles/device-pairing.css';

export default function DeviceLocalBindingPanel({
  grades,
  classes,
  onBound,
}: {
  grades: SchoolGrade[];
  classes: SchoolClass[];
  onBound: () => void;
}) {
  const [classId, setClassId] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <section className="device-pairing device-pairing--admin" aria-label="直接绑定本机">
      <h3>直接绑定本机</h3>
      <p>管理员已登录时，选择班级即可完成登记；无需生成或输入配对码。</p>
      <label className="device-pairing__class-field">
        <span>本机所属班级</span>
        <InlineSelect
          className="set-input device-local-binding__select"
          ariaLabel="本机所属班级"
          value={classId}
          disabled={busy}
          onChange={setClassId}
          options={[
            { value: '', label: '请选择班级' },
            ...classes.map((item) => ({ value: item.id, label: classDisplayName(grades, classes, item.id) })),
          ]}
        />
      </label>
      <button
        type="button"
        disabled={busy || !classId}
        onClick={async () => {
          const target = classes.find((item) => item.id === classId);
          if (!target) return;
          setBusy(true);
          try {
            const result = await setupManagedDevice({
              bindManagement: false,
              gradeId: target.gradeId,
              classId: target.id,
            });
            if (result.conflict) {
              notify('error', '该班级已有考试端，请先在设备管理中撤销或替换原设备。');
              return;
            }
            notify('success', `本机已绑定到${classDisplayName(grades, classes, target.id)}。`);
            onBound();
          } catch (error) {
            notify('error', error instanceof Error ? error.message : '本机绑定失败');
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? '正在绑定…' : '绑定本机'}
      </button>
    </section>
  );
}
