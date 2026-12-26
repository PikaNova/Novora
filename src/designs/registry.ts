import { lazy } from 'react';
import type { DesignMeta } from './types';
import type { DesignComponent } from './types';
import { DESIGN_THUMBS } from './previews';
const CommandDeck = lazy(() => import('./CommandDeck'));
const CleanFocus = lazy(() => import('./CleanFocus'));
const Blackboard = lazy(() => import('./Blackboard'));
const Emergency = lazy(() => import('./Emergency'));
const Editorial = lazy(() => import('./Editorial'));
const OnlineSchedule = lazy(() => import('./OnlineSchedule'));
const SunriseSchedule = lazy(() => import('./LightDesigns').then((m) => ({ default: m.SunriseSchedule })));
const PaletteDashboard = lazy(() => import('./LightDesigns').then((m) => ({ default: m.PaletteDashboard })));
const OrbitFocus = lazy(() => import('./LightDesigns').then((m) => ({ default: m.OrbitFocus })));
const PeachTaskBoard = lazy(() => import('./LightDesigns').then((m) => ({ default: m.PeachTaskBoard })));
const PosterGrid = lazy(() => import('./LightDesigns').then((m) => ({ default: m.PosterGrid })));
const IceColumns = lazy(() => import('./LightDesigns').then((m) => ({ default: m.IceColumns })));
const NeonQuartz = lazy(() => import('./DarkDesigns').then((m) => ({ default: m.NeonQuartz })));
const CinemaRedline = lazy(() => import('./DarkDesigns').then((m) => ({ default: m.CinemaRedline })));
/** 已针对手机端窄屏适配的设计（其余设计在手机端置灰并提示“电脑端最佳”）。 */
export const MOBILE_READY_IDS = new Set([
  'clean-focus',
  'palette-dashboard',
  'command-deck',
  'emergency',
  'online-schedule',
]);
const item = (
  id: string,
  name: string,
  description: string,
  theme: 'light' | 'dark',
  component: DesignComponent,
): DesignMeta => ({
  id,
  name,
  description,
  theme,
  component,
  thumb: DESIGN_THUMBS[id],
  mobileReady: MOBILE_READY_IDS.has(id),
});
export const DESIGNS: DesignMeta[] = [
  item('command-deck', '深色指挥舱', '深蓝黑、高信息密度，适合长时间运行的大屏。', 'dark', CommandDeck),
  item('online-schedule', '在线日程', '深色网格、主科目与完整日程并列，适合连续多场考试。', 'dark', OnlineSchedule),
  item('blackboard', '校园黑板', '黑板绿 + 暖白、圆形进度环，传统庄重氛围。', 'dark', Blackboard),
  item('neon-quartz', '霓虹石英', '深紫石英与青绿色时间轴，冷静且高辨识。', 'dark', NeonQuartz),
  item('cinema-redline', '影院红线', '影院黑与上下红线，左对齐的高对比时钟。', 'dark', CinemaRedline),
  item('emergency', '高对比应急', '高亮 LED、顶部状态条，远距离极速辨识。', 'dark', Emergency),
  item('clean-focus', '清爽聚焦', '白底考试蓝、低压力，适合明亮教室与投影。', 'light', CleanFocus),
  item('editorial', '编辑排版', '三栏版式、朱红秒数，适合大厅与展板。', 'light', Editorial),
  item('sunrise-schedule', '晨光日程', '浅天蓝与晨光黄，主时钟配右侧进度卡。', 'light', SunriseSchedule),
  item('palette-dashboard', '色卡仪表盘', '暖白大面板与四象限色卡，信息清晰有序。', 'light', PaletteDashboard),
  item('orbit-focus', '圆环聚焦', '薄荷留白与中心进度环，突出专注与节奏。', 'light', OrbitFocus),
  item('peach-task-board', '蜜桃任务板', '当前场次与后续队列，适合一日多场考试。', 'light', PeachTaskBoard),
  item('poster-grid', '海报网格', '深蓝、明黄与暖白的强识别海报布局。', 'light', PosterGrid),
  item('ice-columns', '冰蓝分栏', '日期、主时钟、倒计时三栏秩序，正式易扫读。', 'light', IceColumns),
];
export const DEFAULT_DESIGN_ID = DESIGNS[0].id;
export function getDesign(id: string | null | undefined): DesignMeta {
  return DESIGNS.find((d) => d.id === id) ?? DESIGNS[0];
}
export function isMobileReadyDesign(id: string | null | undefined): boolean {
  return !!DESIGNS.find((d) => d.id === id)?.mobileReady;
}
/** 手机端推荐设计（已适配），用于在切换窗置顶展示。 */
export const MOBILE_READY_DESIGNS = DESIGNS.filter((d) => d.mobileReady);
