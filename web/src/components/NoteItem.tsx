import { useEffect } from 'react';
import { writeClipboard } from '../lib/clipboard';
import { dueLabel, fullLabel, pastLabel, splitBody } from '../lib/date';
import { plainText } from '../lib/rich';
import { isNew } from '../lib/scheduler';
import { snippet, type SearchHit } from '../lib/search';
import { toast } from '../store';
import type { StoredNote } from '../types';
import { ArrowLeftIcon, CheckIcon, CopyIcon, LinkIcon, PencilIcon, TrashIcon } from './Icons';
import { Marked, Rich } from './Rich';

interface Props {
  note: StoredNote;
  /** 搜索命中的单元，用来标亮 */
  marks: string[];
  /** 关联度百分比；只在搜索态显示 */
  score?: number;
  expanded: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onArchive: () => void;
  related: SearchHit[];
  /** 正文里用 [[标题]] 指向这条笔记的那些，反过来看 */
  backlinks: { id: string; title: string }[];
  onJump: (id: string) => void;
  /** 正在复习的那条，流里标一下 */
  featured?: boolean;
  /** 多选模式：点整条是勾选，不是展开 */
  selectMode?: boolean;
  selected?: boolean;
  onSelect?: (event: { shiftKey: boolean }) => void;
  /** 顺着内链跳过来时，指向来处，让用户能退回去 */
  backTo?: { title: string; onClick: () => void };
}

export function NoteItem({
  note,
  marks,
  score,
  expanded,
  onToggle,
  onEdit,
  onDelete,
  onArchive,
  related,
  backlinks,
  onJump,
  featured,
  selectMode,
  selected,
  onSelect,
  backTo,
}: Props) {
  const now = Date.now();
  const { title, rest } = splitBody(note.body);
  const heading = plainText(title);
  // 搜索时预览从命中处截，不然你看到的一行跟搜索词毫无关系
  const flat = plainText(rest);
  const preview = marks.length > 0 ? snippet(flat, marks) : flat;

  // 展开后把第一个命中滚进视野 —— 长笔记里命中常常在几十行之后
  useEffect(() => {
    if (!expanded) return;
    const frame = requestAnimationFrame(() => {
      const root = document.getElementById(`note-${note.id}`);
      root?.querySelector('mark.hit')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, note.id]);

  /** 整条复制出去：发给同事、贴进别的工具，保持原来的记号 */
  async function copyNote() {
    const ok = await writeClipboard(note.body);
    toast(ok ? '整条复制好了' : '复制不了，浏览器没给剪贴板权限', ok ? 'ok' : 'warn');
  }

  /**
   * 复制成纯文本：去掉 markdown 标记和代码围栏。
   *
   * 贴到聊天工具或者工单里的时候，`**粗体**` 和 ``` 那几行只会碍事。
   */
  async function copyPlain() {
    const ok = await writeClipboard(plainText(note.body));
    toast(ok ? '复制成纯文本了' : '复制不了，浏览器没给剪贴板权限', ok ? 'ok' : 'warn');
  }

  /** 复制成内链写法，粘到别的笔记里就成了一条虚线链接 */
  async function copyLink() {
    const target = plainText(title) || note.body.slice(0, 20);
    const ok = await writeClipboard(`[[${target}]]`);
    toast(ok ? `复制了 [[${target}]]，粘到别的笔记里就行` : '复制不了', ok ? 'ok' : 'warn');
  }

  return (
    <li id={`note-${note.id}`} className={`item ${expanded && !selectMode ? 'is-open' : ''} ${featured ? 'is-featured' : ''} ${selected ? 'is-selected' : ''}`}>
      <button
        type="button"
        className="item-head"
        onClick={selectMode ? onSelect : onToggle}
        aria-expanded={selectMode ? undefined : expanded}
        aria-pressed={selectMode ? Boolean(selected) : undefined}
      >
        {selectMode ? (
          <span className={`item-check ${selected ? 'is-on' : ''}`} aria-hidden="true">
            {selected && <CheckIcon size={11} />}
          </span>
        ) : (
          <span className="item-dot" aria-hidden="true" />
        )}

        <span className="item-text">
          {/* 标题在列表里会被截断，悬停看全 —— 但空标题别把 "(空)" 当提示词 */}
          <span className="item-title" title={heading || undefined}>
            <Marked text={heading || '(空)'} marks={marks} />
          </span>

          {preview && (
            <span className="item-preview">
              <Marked text={preview} marks={marks} />
            </span>
          )}

          <span className="item-meta">
            <span title={fullLabel(note.createdAt)}>{pastLabel(note.createdAt, now)}</span>
            {note.reviewCount > 0 && (
              <>
                <span className="dot-sep" />
                <span>复习 {note.reviewCount} 次</span>
              </>
            )}
            {!note.archivedAt && note.reviewCount > 0 && note.memory.due < now && (
              <>
                <span className="dot-sep" />
                <span className="item-overdue">
                  {Math.floor((now - note.memory.due) / 86_400_000) >= 1
                    ? `逾期 ${Math.floor((now - note.memory.due) / 86_400_000)} 天`
                    : '今天到期'}
                </span>
              </>
            )}
            {note.archivedAt ? (
              <>
                <span className="dot-sep" />
                <span className="item-archived">已归档</span>
              </>
            ) : (
              !expanded && (
                <>
                  <span className="dot-sep" />
                  <span className="item-due">
                    {isNew(note) ? '还没看过' : `下次 ${dueLabel(note.memory.due, now)}`}
                  </span>
                </>
              )
            )}
          </span>
        </span>

        {typeof score === 'number' && (
          <span className="item-score" title="和搜索词的相关度">
            {score}%
          </span>
        )}
      </button>

      {expanded && (
        <div className="item-open">
          {backTo && (
            <button type="button" className="back-link" onClick={backTo.onClick}>
              <ArrowLeftIcon size={13} />
              回到「{backTo.title}」
            </button>
          )}

          {rest && (
            <div className="item-body">
              <Rich text={rest} marks={marks} />
            </div>
          )}

          {backlinks.length > 0 && (
            <div className="item-related">
              <span className="item-related-label">
                <LinkIcon />
                被 {backlinks.length} 条提到
              </span>
              <ul>
                {backlinks.map((item) => (
                  <li key={item.id}>
                    <button type="button" onClick={() => onJump(item.id)}>
                      <span className="item-related-text">{item.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {related.length > 0 && (
            <div className="item-related">
              <span className="item-related-label">
                <LinkIcon />
                讲得相近的
              </span>
              <ul>
                {related.map((hit) => {
                  const other = plainText(splitBody(hit.note.body).title);
                  return (
                    <li key={hit.note.id}>
                      <button type="button" onClick={() => onJump(hit.note.id)}>
                        <span className="item-related-text">{other || '(空)'}</span>
                        <span className="item-related-score">{hit.score}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <div className="item-actions">
            <button type="button" className="link" onClick={onEdit}>
              <PencilIcon />
              改一下
            </button>
            <span className="dot-sep" />
            <button type="button" className="link" onClick={() => void copyNote()}>
              <CopyIcon />
              复制
            </button>
            <span className="dot-sep" />
            <button type="button" className="link" onClick={() => void copyPlain()}>
              纯文本
            </button>
            <span className="dot-sep" />
            <button type="button" className="link" onClick={() => void copyLink()}>
              <LinkIcon />
              引用
            </button>
            <span className="dot-sep" />
            <button type="button" className="link" onClick={onArchive}>
              {note.archivedAt ? '恢复复习' : '不再复习'}
            </button>
            <span className="dot-sep" />
            <button
              type="button"
              className="link link-danger"
              onClick={onDelete}
            >
              <TrashIcon />
              删除
            </button>
            {/* 长笔记滚到底之后，不用再滚回顶部去点标题 */}
            {rest.length > 900 && (
              <>
                <span className="dot-sep" />
                <button type="button" className="link" onClick={onToggle}>
                  收起
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
