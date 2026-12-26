import { useEffect, useState, type ReactNode } from 'react';
import { Globe, Image, RotateCcw, Save, School } from 'lucide-react';
import InlineSelect from '../InlineSelect';
import { Switch } from './Switch';
import { CHINA_PROVINCES, schoolFullName } from '../../data/provinces';
import { useSchoolInfoSettings } from '../../hooks/settings/useSchoolInfoSettings';
import { fileToContainedDataUrl } from '../../utils/imageResize';
import { isLogoSource } from '../../utils/settings/site';

const LOGOS = [
  ['schoolLogo', '通用校标', '默认用于首页与考试页'],
  ['schoolLogoOnDark', '深色背景校标', '适合浅色文字或透明底图案'],
  ['schoolLogoOnLight', '浅色背景校标', '适合深色文字或透明底图案'],
  ['schoolPrintLogo', '打印专用校标', '用于安排表和 PDF 页眉'],
] as const;

export default function SchoolInfoSection({
  canEditSchool,
  onPendingChange,
}: {
  canEditSchool: boolean;
  onPendingChange: (pending: boolean) => void;
}) {
  const { draft, setDraft, dirty, saving, loadingLatest, errors, status, save, reset, loadLatest, conflict } =
    useSchoolInfoSettings(canEditSchool);
  const [uploadError, setUploadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const disabled = !canEditSchool || saving || loadingLatest || uploading;
  useEffect(() => {
    onPendingChange(dirty || saving || uploading);
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty || saving || uploading) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      onPendingChange(false);
    };
  }, [dirty, saving, uploading, onPendingChange]);
  const field = (key: string, label: string, control: ReactNode) => (
    <div className="set-row set-site__field">
      <label className="set-label" htmlFor={`site-${key}`}>
        {label}
      </label>
      {control}
      {errors[key] && (
        <span id={`site-${key}-error`} className="set-site__error" role="alert">
          {errors[key]}
        </span>
      )}
    </div>
  );
  const input = (
    key: string,
    value: string,
    onChange: (value: string) => void,
    placeholder: string,
    maxLength = 200,
  ) => (
    <input
      id={`site-${key}`}
      className="set-input"
      value={value}
      disabled={disabled}
      maxLength={maxLength}
      aria-invalid={Boolean(errors[key])}
      aria-describedby={errors[key] ? `site-${key}-error` : undefined}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
    />
  );
  return (
    <form
      className="set-site"
      onSubmit={(event) => {
        event.preventDefault();
        if (!uploading) void save();
      }}
    >
      <div className="set-site__heading">
        <div>
          <h2>基础信息</h2>
          <p>管理学校资料、站点信息与视觉识别。</p>
        </div>
        <div className="set-inline-actions">
          <button
            type="button"
            className="set-btn"
            disabled={disabled || !dirty}
            onClick={() => {
              reset();
              setUploadError('');
            }}
          >
            <RotateCcw />
            撤销修改
          </button>
          <button type="submit" className="set-btn set-btn--primary" disabled={disabled || !dirty || conflict}>
            <Save />
            {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
      </div>
      {!canEditSchool && <p className="set-note set-note--warn">当前账号无权修改基础信息。</p>}
      <div className="set-site__feedback" role="status" aria-live="polite">
        {status || (dirty ? '有未保存的修改' : '配置与已保存内容一致')}
        {conflict && (
          <button type="button" className="set-btn" disabled={disabled} onClick={loadLatest}>
            放弃草稿并载入最新配置
          </button>
        )}
      </div>
      <div className="set-site__grid">
        <section className="set-card">
          <h3 className="set-card__title">
            <Globe size={18} />
            基础资料
          </h3>
          <div className="set-fieldset">
            {field(
              'province',
              '省份 / 地区',
              <InlineSelect
                className="set-input"
                ariaLabel="省份 / 地区"
                disabled={disabled}
                value={draft.province}
                onChange={(province) => setDraft((value) => ({ ...value, province }))}
                options={[
                  { value: '', label: '请选择省份或地区' },
                  ...CHINA_PROVINCES.map((value) => ({ value, label: value })),
                ]}
              />,
            )}
            {field(
              'schoolName',
              '学校名称',
              input(
                'schoolName',
                draft.schoolName,
                (schoolName) => setDraft((value) => ({ ...value, schoolName })),
                '请输入学校名称',
                80,
              ),
            )}
            <p className="set-note">完整校名：{schoolFullName(draft.province, draft.schoolName) || '尚未填写'}</p>
            {field(
              'siteTitle',
              '站点标题',
              input(
                'siteTitle',
                draft.seo.siteTitle,
                (siteTitle) => setDraft((value) => ({ ...value, seo: { ...value.seo, siteTitle } })),
                '如：XX学校考试看板',
                80,
              ),
            )}
            {field(
              'titleSuffix',
              '页面标题后缀',
              input(
                'titleSuffix',
                draft.seo.titleSuffix,
                (titleSuffix) => setDraft((value) => ({ ...value, seo: { ...value.seo, titleSuffix } })),
                '如：考试看板',
                60,
              ),
            )}
            {field(
              'siteUrl',
              '站点公开地址',
              input(
                'siteUrl',
                draft.seo.siteUrl,
                (siteUrl) => setDraft((value) => ({ ...value, seo: { ...value.seo, siteUrl } })),
                'https://exam.example.edu.cn',
              ),
            )}
            {field(
              'description',
              '站点描述',
              <textarea
                id="site-description"
                className="set-input"
                rows={3}
                maxLength={200}
                disabled={disabled}
                value={draft.seo.description}
                onChange={(event) =>
                  setDraft((value) => ({ ...value, seo: { ...value.seo, description: event.target.value } }))
                }
                placeholder="一句话介绍本校考试看板"
              />,
            )}
            {field(
              'keywords',
              '关键词',
              input(
                'keywords',
                draft.seo.keywords,
                (keywords) => setDraft((value) => ({ ...value, seo: { ...value.seo, keywords } })),
                '学校名称, 考试安排',
                120,
              ),
            )}
          </div>
          <h3 className="set-site__subtitle">备案信息</h3>
          <div className="set-fieldset">
            {field(
              'icp',
              'ICP备案号',
              input(
                'icp',
                draft.filing.icp,
                (icp) => setDraft((value) => ({ ...value, filing: { ...value.filing, icp } })),
                '如：京ICP备12345678号',
              ),
            )}
            {field(
              'publicSecurity',
              '公安联网备案号',
              input(
                'publicSecurity',
                draft.filing.publicSecurity,
                (publicSecurity) => setDraft((value) => ({ ...value, filing: { ...value.filing, publicSecurity } })),
                '如：京公网安备 11010102000001 号',
              ),
            )}
            <div className="set-row">
              <label className="set-label" htmlFor="site-filing-icon">
                显示备案图标
              </label>
              <Switch
                id="site-filing-icon"
                checked={draft.filing.showIcon}
                disabled={disabled}
                onChange={(showIcon) => setDraft((value) => ({ ...value, filing: { ...value.filing, showIcon } }))}
              />
            </div>
            <p className="set-note">填写后显示在首页底部，可点击前往备案查询。</p>
          </div>
        </section>
        <section className="set-card">
          <h3 className="set-card__title">
            <Image size={18} />
            视觉识别
          </h3>
          <p className="set-note">上传图片或填写图片地址。专用校标留空时使用通用校标；上传保留完整比例与透明背景。</p>
          {LOGOS.map(([key, label, hint]) => (
            <div className="set-site__logo" key={key}>
              {field(
                key,
                label,
                input(
                  key,
                  draft[key].startsWith('data:') ? '' : draft[key],
                  (url) => setDraft((value) => ({ ...value, [key]: url })),
                  draft[key].startsWith('data:') ? '已上传本地图片，可填写地址替换' : 'https://example.edu.cn/logo.png',
                  2000,
                ),
              )}
              <div className="set-inline-actions">
                <label className={`set-btn${disabled ? ' is-dim' : ''}`}>
                  上传图片
                  <input
                    type="file"
                    hidden
                    disabled={disabled}
                    accept="image/png,image/jpeg,image/webp"
                    onChange={async (event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (!file) return;
                      setUploading(true);
                      setUploadError('');
                      try {
                        const url = await fileToContainedDataUrl(file);
                        setDraft((value) => ({ ...value, [key]: url }));
                      } catch (error) {
                        setUploadError(error instanceof Error ? error.message : '图片上传失败');
                      } finally {
                        setUploading(false);
                      }
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="set-btn"
                  disabled={disabled || !draft[key]}
                  onClick={() => setDraft((value) => ({ ...value, [key]: '' }))}
                >
                  移除
                </button>
                <span className="set-note">{hint}</span>
              </div>
            </div>
          ))}
          {uploadError && (
            <p className="set-site__error" role="alert">
              {uploadError}
            </p>
          )}
          <h3 className="set-site__subtitle">显示预览</h3>
          <div className="set-site__previews">
            {(['dark', 'light', 'print'] as const).map((variant) => {
              const src =
                (variant === 'dark'
                  ? draft.schoolLogoOnDark
                  : variant === 'light'
                    ? draft.schoolLogoOnLight
                    : draft.schoolPrintLogo) || draft.schoolLogo;
              return (
                <div className={`set-site__preview set-site__preview--${variant}`} key={variant}>
                  <LogoPreview src={isLogoSource(src) ? src : ''} />
                  <strong>{draft.schoolName || '学校名称'}</strong>
                  <span>{variant === 'dark' ? '深色背景' : variant === 'light' ? '浅色背景' : '打印页眉'}</span>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </form>
  );
}

function LogoPreview({ src }: { src: string }) {
  const [failedSource, setFailedSource] = useState('');
  return src && src !== failedSource ? (
    <img src={src} alt="校标预览" onError={() => setFailedSource(src)} />
  ) : (
    <span className="set-site__placeholder">
      <School size={24} />
      {src ? '图片无法加载' : '未设置校标'}
    </span>
  );
}
