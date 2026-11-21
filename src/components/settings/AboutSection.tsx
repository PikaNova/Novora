import { BookOpen, ExternalLink, Github, Info } from 'lucide-react';
import Mascot from '../Mascot';
import { APP_VERSION, COMMIT_SHA } from '../../services/telemetry';
import { useAboutSettings } from '../../hooks/settings/useAboutSettings';

const AUTHOR_NAME = 'PikaNova';
/**
 * 「关于」里的 GitHub 链接指向公开仓库 Novora。
 * 这里以前误填成了文档站地址（链接文字写着 PikaNova/Novora，点开却是维护文档）。
 * 注意别写成 Novora-future——那是内部开发仓库，公开仓库是 Novora。
 */
const REPOSITORY_URL = 'https://github.com/PikaNova/Novora';

/**
 * 设置页“关于”卡片（含作者水印页脚）。
 * 从 SettingsPage.tsx 提取，行为与原页面完全一致。
 */
export default function AboutSection() {
  const { readmeOpen, readmeHtml, toggleReadme, openReadmeInNewTab } = useAboutSettings();

  return (
    <>
      <section className="set-card">
        <div className="set-card__head">
          <h2 className="set-card__title">
            <Info size={20} />
            关于
          </h2>
        </div>
        <div className="set-about">
          <div className="set-about__identity">
            <div className="set-about__lockup">
              <Mascot className="set-about__mascot" size={80} alt="项目吉祥物" />
              <div>
                <div className="set-about__brand">NOVORA</div>
                <p className="set-about__description">考试管理与教室大屏</p>
              </div>
            </div>
          </div>
          <dl className="set-about__details">
            <div>
              <dt>Version</dt>
              <dd className="set-about__version">{APP_VERSION}</dd>
            </div>
            <div>
              <dt>Build</dt>
              <dd>
                <code className="set-about__build">{COMMIT_SHA === 'dev' || !COMMIT_SHA ? '未知' : COMMIT_SHA}</code>
              </dd>
            </div>
          </dl>
          <div className="set-about__resources">
            <a className="set-about__resource" href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer">
              <Github size={17} aria-hidden="true" /> GitHub <ExternalLink size={14} aria-hidden="true" />
            </a>
            <button className="set-about__resource" onClick={toggleReadme} aria-expanded={readmeOpen}>
              <BookOpen size={17} aria-hidden="true" /> {readmeOpen ? '收起 README' : '查看 README'}
            </button>
            <button className="set-about__resource set-btn--desktop-only" onClick={openReadmeInNewTab}>
              <ExternalLink size={17} aria-hidden="true" /> 新标签页打开 README
            </button>
          </div>
        </div>
        {readmeOpen && <div className="set-readme md-body" dangerouslySetInnerHTML={{ __html: readmeHtml }} />}
      </section>
      <footer className="set-author-watermark">Made by {AUTHOR_NAME}</footer>
    </>
  );
}
