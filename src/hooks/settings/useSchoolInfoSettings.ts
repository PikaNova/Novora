import { useRef, useState } from 'react';
import { getAppSettings, updateExamSettings } from '../../utils/appSettings';
import { fetchExamsFromServer, getCloudSnapshot, saveExamsToServer } from '../../services/examService';
import { buildExamSaveInput } from '../../utils/settings/buildExamSaveInput';
import { formatApiError } from '../../services/apiError';
import { notify } from '../../services/notify';
import { reportNow } from '../../services/telemetry';
import { sameJson } from '../../shared/jsonCompare';
import { applySiteDraft, siteDraftFrom, validateSiteDraft } from '../../utils/settings/site';

export function useSchoolInfoSettings(canEditSchool: boolean) {
  const [baseline, setBaseline] = useState(() => getAppSettings().exam.initialization);
  const [draft, setDraft] = useState(() => siteDraftFrom(baseline));
  const [baseVersion, setBaseVersion] = useState(() => getCloudSnapshot()?.updatedAt ?? 0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [conflict, setConflict] = useState(false);
  const savingRef = useRef(false);
  const dirty = !sameJson(draft, siteDraftFrom(baseline));

  const reset = () => {
    setDraft(siteDraftFrom(baseline));
    setErrors({});
    setStatus('');
  };

  const save = async () => {
    if (!canEditSchool || savingRef.current || !dirty) return;
    const nextErrors = validateSiteDraft(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      setStatus('请检查标出的字段后再保存');
      return;
    }
    // Refuse to overwrite an initialization update received while this form was open.
    const current = getAppSettings().exam.initialization;
    if (!sameJson(current, baseline)) {
      setConflict(true);
      setStatus('基础信息已被更新。草稿已保留，请载入最新配置后重新修改。');
      return;
    }
    const initialization = applySiteDraft(current, draft);
    savingRef.current = true;
    setSaving(true);
    setStatus('正在保存配置…');
    try {
      const result = await saveExamsToServer(buildExamSaveInput({ initialization, baseUpdatedAt: baseVersion }));
      if (typeof result === 'number') {
        updateExamSettings({ initialization });
        setBaseline(initialization);
        setDraft(siteDraftFrom(initialization));
        setBaseVersion(result);
        setConflict(false);
        setStatus('配置已保存');
        notify('success', '基础信息与站点品牌已保存。');
        void reportNow('school_name_updated');
      } else if (result && typeof result === 'object' && result.kind === 'conflict') {
        setConflict(true);
        setStatus('服务器上的配置已更新，本次未覆盖。草稿已保留，请载入最新配置后重新修改。');
      } else {
        const message =
          result === 'unauthorized'
            ? '登录已失效，请重新登录后再保存。当前草稿已保留。'
            : result && typeof result === 'object' && result.kind === 'error'
              ? formatApiError(result.error, '保存失败，请重试')
              : '保存失败，请检查连接后重试。';
        setStatus(message);
        notify('error', message, '保存失败');
      }
    } catch {
      setStatus('保存失败，草稿已保留，请重试。');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const loadLatest = async () => {
    if (!conflict || loadingLatest) return;
    setLoadingLatest(true);
    setStatus('正在载入服务器最新配置…');
    try {
      const snapshot = await fetchExamsFromServer(undefined, { fresh: true });
      if (!snapshot?.initialization) {
        setStatus('暂时无法载入服务器最新配置。草稿仍保留，请检查连接后重试。');
        return;
      }
      const latest = snapshot.initialization;
      const version = snapshot.updatedAt;
      updateExamSettings({ initialization: latest });
      setBaseline(latest);
      setBaseVersion(version);
      setDraft(siteDraftFrom(latest));
      setErrors({});
      setStatus('已载入最新配置');
      setConflict(false);
    } catch {
      setStatus('载入服务器最新配置失败。草稿仍保留，请检查连接后重试。');
    } finally {
      setLoadingLatest(false);
    }
  };

  return { draft, setDraft, dirty, saving, loadingLatest, errors, status, save, reset, loadLatest, conflict };
}
