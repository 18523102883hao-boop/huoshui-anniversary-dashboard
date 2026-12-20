import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CalendarClock, Check, ClipboardList, UserRound } from 'lucide-react';
import { SlideOverDrawer } from './SlideOverDrawer';
import { SkeletonRows } from './Skeleton';
import { api, ApiError } from '../lib/api';
import { formatDate, formatDateTime, entryStatusText } from '../lib/format';
import { levelStyle } from '../lib/levels';
import type { StudentDetail } from '../lib/types';

function toGenderValue(raw: string | undefined): '' | 'male' | 'female' {
  const text = String(raw || '').trim().toLowerCase();
  if (text === 'male' || text === '男' || text === '男生' || text === '1') return 'male';
  if (text === 'female' || text === '女' || text === '女生' || text === '2') return 'female';
  return '';
}

function genderLabel(raw: string | undefined): string {
  const v = toGenderValue(raw);
  return v === 'male' ? '男' : v === 'female' ? '女' : '—';
}

/** 学员档案与体测详情抽屉（含出生日期与性别快速补录，支持国标自动算分） */
export function StudentDetailDrawer({
  studentId,
  onClose,
  onUpdated
}: {
  studentId: string | null;
  onClose: () => void;
  onUpdated?: () => void;
}) {
  const navigate = useNavigate();
  const [detail, setDetail] = useState<StudentDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [gender, setGender] = useState<'' | 'male' | 'female'>('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (!studentId) {
      setDetail(null);
      setError('');
      setSaveMsg('');
      setSaveError('');
      return;
    }
    let alive = true;
    setLoading(true);
    setError('');
    setSaveMsg('');
    setSaveError('');
    api.get<StudentDetail>(`/api/hub/students/${encodeURIComponent(studentId)}`)
      .then((result) => {
        if (!alive) return;
        setDetail(result);
        setBirthDate(result.student.birthDate || '');
        setGender(toGenderValue(result.student.gender));
      })
      .catch((requestError) => { if (alive) setError(requestError instanceof ApiError ? requestError.message : '学员档案加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [studentId]);

  async function handleSaveProfile() {
    if (!detail || saving) return;
    setSaving(true);
    setSaveMsg('');
    setSaveError('');
    try {
      const result = await api.patch<{ student: StudentDetail['student'] }>(
        `/api/hub/students/${encodeURIComponent(detail.student.id)}`,
        { birthDate: birthDate.trim(), gender }
      );
      setDetail((prev) => prev ? {
        ...prev,
        student: {
          ...prev.student,
          birthDate: result.student.birthDate || '',
          gender: result.student.gender || '',
          age: result.student.age
        }
      } : prev);
      setSaveMsg('已保存，小程序体测页将按最新资料自动算分');
      onUpdated?.();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  const level = detail ? levelStyle(detail.student.level) : levelStyle('');
  const missingForScore = detail && (!detail.student.birthDate || !toGenderValue(detail.student.gender));

  return (
    <SlideOverDrawer
      open={Boolean(studentId)}
      title={detail?.student.name || '学员档案'}
      subtitle={detail ? `${genderLabel(detail.student.gender)} · ${detail.student.age ? `${detail.student.age} 岁` : '年龄未登记'} · 入馆 ${formatDate(detail.student.enrollDate)}` : undefined}
      onClose={onClose}
      headerExtra={detail ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="badge" style={{ background: level.bg, color: level.fg }}>{level.text}</span>
          <span className="badge badge-neutral"><UserRound size={12} />{detail.student.coachName || '未分配教练'}</span>
          {missingForScore ? <span className="badge badge-warning">待补录生日/性别以启用国标评分</span> : null}
        </div>
      ) : null}
      footer={
        <button
          type="button"
          className="btn btn-primary btn-block"
          disabled={!detail}
          onClick={() => {
            if (!detail) return;
            onClose();
            navigate(`/assessment?student=${encodeURIComponent(detail.student.id)}`);
          }}
        >
          <ClipboardList size={16} />
          前往体测中心补录
        </button>
      }
    >
      {loading ? <SkeletonRows rows={6} /> : null}
      {error ? <div className="field-error">{error}</div> : null}

      {!loading && detail ? (
        <section className="subcard" style={{ padding: '14px 16px', marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <strong style={{ fontSize: 13 }}>国标评分基础信息</strong>
            <span className="faint" style={{ fontSize: 12 }}>按 9 月 1 日入学口径自动匹配学段</span>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: '0 0 110px' }}>
              <span className="caption">性别</span>
              <select
                className="input"
                value={gender}
                onChange={(event) => { setGender(event.target.value as '' | 'male' | 'female'); setSaveMsg(''); }}
                aria-label="学员性别"
              >
                <option value="">未填写</option>
                <option value="male">男</option>
                <option value="female">女</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 160px' }}>
              <span className="caption">出生日期</span>
              <input
                type="date"
                className="input"
                value={birthDate}
                onChange={(event) => { setBirthDate(event.target.value); setSaveMsg(''); }}
                aria-label="学员出生日期"
              />
            </label>
            <button type="button" className="btn btn-secondary" disabled={saving} onClick={handleSaveProfile}>
              <Check size={14} />
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
          {saveError ? <div className="field-error" style={{ marginTop: 8 }}>{saveError}</div> : null}
          {saveMsg ? <div style={{ marginTop: 8, fontSize: 12, color: 'var(--status-success)' }}>{saveMsg}</div> : null}
        </section>
      ) : null}

      {!loading && detail && detail.assessmentHistory.length === 0 ? (
        <div className="faint" style={{ fontSize: 13, lineHeight: 1.8 }}>
          该学员还没有体测记录。可以点击下方按钮前往体测中心进行首次录入。
        </div>
      ) : null}
      {!loading && detail ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {detail.assessmentHistory.map((batch) => (
            <section key={batch.batchId} className="subcard" style={{ padding: '14px 16px' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
                <strong style={{ fontSize: 13 }}>{batch.batchName}</strong>
                <span className="faint" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <CalendarClock size={12} />{formatDate(batch.businessDate)}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
                {batch.entries.map((entry) => (
                  <div key={`${batch.batchId}-${entry.projectId}`} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 13, color: 'var(--text-secondary)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.projectName}</span>
                    {entry.status === 'measured' ? (
                      <span className="tabular" style={{ fontSize: 14, fontWeight: 600 }}>{entry.displayValue}{entry.unitLabel}</span>
                    ) : (
                      <span className="badge badge-warning" title={entry.note}>{entryStatusText(entry.status)}</span>
                    )}
                    <span className="faint" style={{ fontSize: 11, minWidth: 78, textAlign: 'right' }}>{formatDateTime(entry.updatedAt).slice(5)}</span>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}
