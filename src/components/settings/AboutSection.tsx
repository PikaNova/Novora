import { ExternalLink, Info } from 'lucide-react';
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
          <div className="set-about__meta">
            <div className="set-about__topline">
              <b className="set-about__brand">Novora</b>
              <a className="set-about__link" href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer">
                PikaNova/Novora <ExternalLink size={14} aria-hidden="true" />
              </a>
            </div>
            <div className="set-about__release">
              <b className="set-about__version">v{APP_VERSION}</b>
              <span className="set-about__separator" aria-hidden="true">
                ·
              </span>
              <span className="set-about__build-label">构建</span>
              <code className="set-about__build">{COMMIT_SHA === 'dev' || !COMMIT_SHA ? '未知' : COMMIT_SHA}</code>
            </div>
          </div>
          <div className="set-about__actions">
            <button className="set-btn" onClick={toggleReadme}>
              {readmeOpen ? '收起 README' : '查看 README'}
            </button>
            <button className="set-btn set-btn--desktop-only" onClick={openReadmeInNewTab}>
              在新标签页打开 README.md
            </button>
          </div>
          <div className="about-mascot-row">
            <Mascot className="about-mascot" size={72} alt="项目吉祥物" />
            <span>彩蛋：开发者偷偷塞的吉祥物，每次打开会换一位。</span>
          </div>
        </div>
        {readmeOpen && <div className="set-readme md-body" dangerouslySetInnerHTML={{ __html: readmeHtml }} />}
      </section>
      <footer className="set-author-watermark">Made by {AUTHOR_NAME}</footer>
    </>
  );
}
