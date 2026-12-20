import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import { levelStyle } from '../lib/levels';

export interface ComboboxStudent {
  studentId: string;
  studentName: string;
  level: string;
  measuredProjects: number;
  totalProjects: number;
}

/**
 * 极速模糊搜索：姓名实时匹配 + ↑/↓ 移动高亮 + Enter 选中 + ESC 收起。
 * 下拉项展示 姓名 + 8 级泳级徽章 + 已测进度（如 3/9）。
 */
export function StudentCombobox({ students, value, onSelect, placeholder = '搜索学员姓名…' }: {
  students: ComboboxStudent[];
  value: string;
  onSelect: (studentId: string) => void;
  placeholder?: string;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => {
    const keyword = query.trim();
    const list = keyword ? students.filter((student) => student.studentName.includes(keyword)) : students;
    return list.slice(0, 40);
  }, [students, query]);

  useEffect(() => { setHighlight(0); }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  function commit(studentId: string) {
    onSelect(studentId);
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      setHighlight((index) => Math.min(index + 1, Math.max(matches.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = matches[highlight];
      if (target) commit(target.studentId);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  }

  return (
    <div ref={boxRef} style={{ position: 'relative', flex: 1, minWidth: 220 }}>
      <div style={{ position: 'relative' }}>
        <Search size={16} style={{ position: 'absolute', left: 13, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
        <input
          ref={inputRef}
          className="input"
          style={{ paddingLeft: 36 }}
          value={query}
          placeholder={placeholder}
          onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded={open}
          aria-controls="student-combobox-list"
          aria-autocomplete="list"
        />
      </div>
      {open ? (
        <div
          id="student-combobox-list"
          role="listbox"
          style={{
            position: 'absolute', top: 'calc(100% + 6px)', left: 0, right: 0, zIndex: 30,
            background: 'linear-gradient(160deg, #11274a, #0a1934)', borderRadius: 14, boxShadow: 'var(--shadow-float)',
            border: '1px solid var(--border-control)', padding: 6, maxHeight: 320, overflowY: 'auto'
          }}
        >
          {matches.length === 0 ? <div className="muted" style={{ padding: '14px 12px', fontSize: 13 }}>没有匹配的学员</div> : null}
          {matches.map((student, index) => {
            const level = levelStyle(student.level);
            return (
              <button
                key={student.studentId}
                type="button"
                role="option"
                aria-selected={student.studentId === value}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => commit(student.studentId)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, width: '100%', height: 40,
                  padding: '0 10px', borderRadius: 10, border: index === highlight ? '1px solid rgba(57, 127, 156, 0.85)' : '1px solid transparent', cursor: 'pointer', textAlign: 'left',
                  background: index === highlight ? '#123653' : 'transparent',
                  color: 'var(--text-primary)'
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{student.studentName}</span>
                <span className="badge" style={{ background: level.bg, color: level.fg }}>{level.text}</span>
                <span className="faint tabular" style={{ marginLeft: 'auto', fontSize: 12 }}>{student.measuredProjects}/{student.totalProjects}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
