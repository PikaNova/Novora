import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, LayoutGrid, List } from 'lucide-react';
import AdminModalPortal from '../AdminModalPortal';
import InlineSelect from '../InlineSelect';
import Mascot from '../Mascot';
import RefreshButton from './RefreshButton';
import { getAppSettings } from '../../utils/appSettings';
import { formatApiError } from '../../services/apiError';
import { notify } from '../../services/notify';
import { formatDateTimeInZone } from '../../utils/timeSource';
import {
  fetchAnnouncementReceipts,
  remindSchoolAnnouncement,
  type SchoolAnnouncementReceipts,
} from '../../services/examAnnouncements';
import { ANNOUNCEMENT_STYLE_LABELS } from '../../shared/examAnnouncementContracts.js';
import Skeleton from '../Skeleton';

type Props = {
  announcementId: string;
  /** 列表里那行的标题，加载完成前先顶上，避免弹窗空着。 */
  title: string;
  /** 有没有发送提醒的权限（major.edit）。 */
  canRemind?: boolean;
  onClose: () => void;
};

const VIEW_OPTIONS = [
  { value: 'all', label: '全部设备' },
  { value: 'seen', label: '已读' },
  { value: 'unseen', label: '未读' },
  { value: 'undelivered', label: '未送达' },
];

type ReceiptTab = 'devices' | 'classes';

function durationText(ms: number): string {
  if (!ms) return '—';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  return `${Math.round(ms / 60_000)} 分钟`;
}

/**
 * 公告回执明细（设备口径，2026-09-25 定稿）。
 *
 * 「已读」= 这台教室大屏把公告真正展示满 3 秒；「送达」= 设备拉到过这条公告。
 * 应达设备数按发布范围现算：设备换绑后历史公告的应达数会跟着变，这是有意的。
 */
export default function SchoolAnnouncementReceiptsDialog({ announcementId, title, canRemind = false, onClose }: Props) {
  const { grades, classes } = getAppSettings().exam;
  const [data, setData] = useState<SchoolAnnouncementReceipts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [view, setView] = useState('all');
  const [tab, setTab] = useState<ReceiptTab>('devices');
  const [reminding, setReminding] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      setData(await fetchAnnouncementReceipts(announcementId));
      setError('');
    } catch (cause) {
      setError(formatApiError(cause, '回执读取失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // 只在切换公告时重新拉取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [announcementId]);

  const classLabel = useCallback(
    (gradeId: string, classId: string) => {
      const gradeName = grades.find((grade) => grade.id === gradeId)?.name ?? gradeId ?? '未绑定年级';
      const className = classes.find((item) => item.id === classId)?.name ?? (classId || '未绑定班级');
      return `${gradeName} · ${className}`;
    },
    [classes, grades],
  );

  const rows = useMemo(() => {
    if (!data) return [];
    const list = data.receipts.map((item) => ({
      ...item,
      label: classLabel(item.gradeId, item.classId),
      state: item.firstSeenAt ? 'seen' : item.deliveredAt ? 'delivered' : 'undelivered',
    }));
    if (view === 'all') return list;
    if (view === 'seen') return list.filter((item) => item.state === 'seen');
    if (view === 'unseen') return list.filter((item) => item.state === 'delivered');
    return list.filter((item) => item.state === 'undelivered');
  }, [classLabel, data, view]);

  const groups = useMemo(() => {
    const map = new Map<string, { label: string; target: number; seen: number }>();
    for (const item of data?.receipts ?? []) {
      const label = classLabel(item.gradeId, item.classId);
      const entry = map.get(label) ?? { label, target: 0, seen: 0 };
      entry.target += 1;
      if (item.firstSeenAt) entry.seen += 1;
      map.set(label, entry);
    }
    return [...map.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
  }, [classLabel, data]);

  const exportCsv = () => {
    if (!data || typeof document === 'undefined') return;
    const header = ['教室', '设备实例', '送达时间', '首次已读', '最后已读', '已读次数', '累计时长(秒)', '客户端版本'];
    const lines = data.receipts.map((item) =>
      [
        classLabel(item.gradeId, item.classId),
        item.instanceId,
        item.deliveredAt ? formatDateTimeInZone(item.deliveredAt) : '',
        item.firstSeenAt ? formatDateTimeInZone(item.firstSeenAt) : '',
        item.lastSeenAt ? formatDateTimeInZone(item.lastSeenAt) : '',
        String(item.seenCount),
        String(Math.round(item.seenMs / 1000)),
        item.clientVersion,
      ]
        .map((value) => `"${String(value).replace(/"/g, '""')}"`)
        .join(','),
    );
    const csv = `\ufeff${[header.join(','), ...lines].join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `公告回执-${data.announcement.title || data.announcement.id}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const summary = data?.summary;
  const rate = summary && summary.target > 0 ? Math.round((summary.seen / summary.target) * 100) : 0;
  const unseen = Math.max(0, (summary?.target ?? 0) - (summary?.seen ?? 0));

  /**
   * 提醒未读教室：写一个新的 remind_at，教室大屏下次轮询（≤60 秒）会把公告再弹一次。
   * 已经上报过已读的教室不会被打扰（scope='unseen'）。
   */
  const remind = async () => {
    setReminding(true);
    try {
      await remindSchoolAnnouncement(announcementId, 'unseen');
      notify('success', '已发出提醒：还没看过的教室会在 1 分钟内再弹一次。', '提醒已发送');
      await load();
    } catch (cause) {
      notify('error', formatApiError(cause, '提醒发送失败'), '提醒失败');
    } finally {
      setReminding(false);
    }
  };

  return (
    <AdminModalPortal
      className="admin-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="公告回执"
      onClick={onClose}
    >
      <div className="admin-modal admin-modal--wide sann-receipts" onClick={(event) => event.stopPropagation()}>
        <div className="sann-receipts__head">
          <div>
            <h2 className="admin-modal__title" style={{ margin: 0 }}>
              公告回执
            </h2>
            <p className="sann-receipts__lead">
              {data?.announcement.title || title || '未命名公告'}
              {data ? ` · ${ANNOUNCEMENT_STYLE_LABELS[data.announcement.style]} · 按教室大屏统计` : ''}
            </p>
          </div>
          <div className="sann-receipts__actions">
            <RefreshButton className="admin-btn admin-btn--ghost" busy={loading} onRefresh={() => void load()} />
            {canRemind && (
              <button
                className="admin-btn admin-btn--primary"
                type="button"
                disabled={reminding || !data || unseen === 0}
                title={unseen === 0 ? '所有教室都看过这条公告了' : `给还没看过的 ${unseen} 间教室再弹一次`}
                onClick={() => void remind()}
              >
                {reminding ? '发送中…' : `提醒未读教室${unseen > 0 ? `（${unseen}）` : ''}`}
              </button>
            )}
            <button
              className="admin-btn admin-btn--ghost"
              type="button"
              disabled={!data || !data.receipts.length}
              onClick={exportCsv}
            >
              <Download size={15} aria-hidden="true" />
              导出 CSV
            </button>
            <button className="admin-btn admin-btn--ghost" type="button" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        {error && <div className="admin-error">{error}</div>}
        {loading && !data ? (
          <div className="sann-empty" role="status" aria-label="回执加载中">
            <Skeleton variant="panel" />
          </div>
        ) : !data ? (
          <div className="admin-empty">
            <Mascot className="mascot-empty" size={48} alt="" />
            <p>没有读到回执。</p>
          </div>
        ) : (
          <div className="sann-receipts__body">
            <section className="sann-receipts__overview" aria-label="回执概览">
              <div className="sann-receipts__stats">
                <div>
                  <span>应达教室</span>
                  <strong>{summary?.target ?? 0}</strong>
                </div>
                <div>
                  <span>已送达</span>
                  <strong>{summary?.delivered ?? 0}</strong>
                </div>
                <div className="is-primary">
                  <span>已读（≥3 秒）</span>
                  <strong>
                    {summary?.seen ?? 0}
                    <small> · {rate}%</small>
                  </strong>
                </div>
                <div>
                  <span>还没看</span>
                  <strong>{unseen}</strong>
                </div>
              </div>
              <div className="sann-receipts__progress">
                <div className="sann-receipts__bar" role="img" aria-label={`已读 ${rate}%`}>
                  <span style={{ width: `${rate}%` }} />
                </div>
                <span>已读率 {rate}%</span>
              </div>
            </section>

            <section className="sann-receipts__content">
              <div className="sann-receipts__tabs" role="tablist" aria-label="回执视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'devices'}
                  className={tab === 'devices' ? 'is-active' : ''}
                  onClick={() => setTab('devices')}
                >
                  <List size={15} aria-hidden="true" />
                  设备明细
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'classes'}
                  className={tab === 'classes' ? 'is-active' : ''}
                  onClick={() => setTab('classes')}
                >
                  <LayoutGrid size={15} aria-hidden="true" />
                  班级统计
                  <span>{groups.length}</span>
                </button>
              </div>

              {tab === 'devices' ? (
                <>
                  <div className="sann-receipts__toolbar">
                    <InlineSelect value={view} ariaLabel="按回执状态筛选" onChange={setView} options={VIEW_OPTIONS} />
                    <span className="sann-note">
                      共 {data.receipts.length} 台设备 · 当前筛选 {rows.length} 台
                    </span>
                  </div>

                  {rows.length === 0 ? (
                    <div className="sann-empty">这个筛选下没有设备。</div>
                  ) : (
                    <div className="sann-receipts__table">
                      <table>
                        <thead>
                          <tr>
                            <th>教室</th>
                            <th>状态</th>
                            <th>首次已读</th>
                            <th>累计时长</th>
                            <th>次数</th>
                            <th>设备标识</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((item) => (
                            <tr key={item.instanceId} className={item.state === 'seen' ? 'is-seen' : undefined}>
                              <td>{item.label}</td>
                              <td>
                                <span
                                  className={`sann-badge${
                                    item.state === 'seen' ? ' is-active' : item.state === 'delivered' ? '' : ' is-warn'
                                  }`}
                                >
                                  {item.state === 'seen'
                                    ? '已读'
                                    : item.state === 'delivered'
                                      ? '已送达未看'
                                      : '未送达'}
                                </span>
                              </td>
                              <td>{item.firstSeenAt ? formatDateTimeInZone(item.firstSeenAt) : '—'}</td>
                              <td>{durationText(item.seenMs)}</td>
                              <td>{item.seenCount || '—'}</td>
                              <td className="sann-receipts__device" title={item.instanceId}>
                                <code>{item.instanceId}</code>
                                <small>{item.clientVersion ? `版本 ${item.clientVersion}` : '版本未知'}</small>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : (
                <div className="sann-receipts__class-list">
                  {groups.length ? (
                    groups.map((group) => {
                      const percent = group.target ? Math.round((group.seen / group.target) * 100) : 0;
                      return (
                        <div className="sann-receipts__class-row" key={group.label}>
                          <div className="sann-receipts__class-name">
                            <strong>{group.label}</strong>
                            <span>
                              {group.seen}/{group.target} 已读
                            </span>
                          </div>
                          <div
                            className="sann-receipts__class-track"
                            role="img"
                            aria-label={`${group.label} 已读 ${percent}%`}
                          >
                            <span style={{ width: `${percent}%` }} />
                          </div>
                          <strong className="sann-receipts__class-rate">{percent}%</strong>
                        </div>
                      );
                    })
                  ) : (
                    <div className="sann-empty">暂无班级回执。</div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </AdminModalPortal>
  );
}
