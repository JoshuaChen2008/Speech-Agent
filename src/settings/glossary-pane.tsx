import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react'
import Icons from '../ui/shared/fluent-icons'

type Dict = Record<string, any>

export interface GlossaryTerm {
  termId: string
  sourceTerm: string
  targetTerm: string
  note: string | null
  createdAt?: number
  updatedAt?: number
}

function Icon ({ name }: { name: string }): ReactElement {
  return <span dangerouslySetInnerHTML={{ __html: Icons.iconMarkup(name) }} />
}

function unwrapGlossaryResponse (response: any, fallbackMessage: string): Dict {
  if (response && response.ok === false) {
    throw new Error(response?.error?.message || response?.message || fallbackMessage)
  }
  if (response && response.ok === true) return response.value ?? {}
  if (response && typeof response === 'object') return response
  throw new Error(fallbackMessage)
}

export function GlossaryPane ({ shell }: { shell: any }): ReactElement {
  const hasApi = typeof shell?.listGlossaryTerms === 'function'
  const [terms, setTerms] = useState<GlossaryTerm[]>([])
  const [loading, setLoading] = useState(hasApi)
  const [busy, setBusy] = useState(false)
  const [filterText, setFilterText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [sourceTerm, setSourceTerm] = useState('')
  const [targetTerm, setTargetTerm] = useState('')
  const [note, setNote] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ tone: 'status' | 'error', message: string } | null>(null)
  const mountedRef = useRef(true)

  const loadTerms = useCallback(async () => {
    if (!hasApi) {
      setLoading(false)
      return
    }
    try {
      const value = unwrapGlossaryResponse(await shell.listGlossaryTerms(), '无法读取术语表')
      if (!mountedRef.current) return
      setTerms(Array.isArray(value.items) ? value.items : [])
    } catch (error) {
      if (!mountedRef.current) return
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : '无法读取术语表' })
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [hasApi, shell])

  useEffect(() => {
    mountedRef.current = true
    void loadTerms()
    return () => { mountedRef.current = false }
  }, [loadTerms])

  const resetForm = () => {
    setEditingId(null)
    setSourceTerm('')
    setTargetTerm('')
    setNote('')
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || typeof shell?.upsertGlossaryTerm !== 'function') return
    const cleanSource = sourceTerm.trim()
    const cleanTarget = targetTerm.trim()
    const cleanNote = note.trim()
    if (!cleanSource || !cleanTarget) {
      setNotice({ tone: 'error', message: '请同时填写原词与标准写法。' })
      return
    }
    setBusy(true)
    setNotice(null)
    try {
      const payload: Dict = {
        sourceTerm: cleanSource,
        targetTerm: cleanTarget,
        ...(cleanNote ? { note: cleanNote } : { note: null }),
        ...(editingId ? { termId: editingId } : {})
      }
      unwrapGlossaryResponse(await shell.upsertGlossaryTerm(payload), '保存术语失败，请重试。')
      if (!mountedRef.current) return
      resetForm()
      setNotice({ tone: 'status', message: editingId ? '术语已更新。' : '术语已添加到术语表。' })
      await loadTerms()
    } catch (error) {
      if (!mountedRef.current) return
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : '保存术语失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const startEdit = (term: GlossaryTerm) => {
    setEditingId(term.termId)
    setSourceTerm(term.sourceTerm)
    setTargetTerm(term.targetTerm)
    setNote(term.note || '')
    setConfirmDeleteId(null)
    setNotice(null)
  }

  const handleDelete = async (termId: string) => {
    if (busy || typeof shell?.deleteGlossaryTerm !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      unwrapGlossaryResponse(await shell.deleteGlossaryTerm(termId), '删除术语失败，请重试。')
      if (!mountedRef.current) return
      if (editingId === termId) resetForm()
      setConfirmDeleteId(null)
      setNotice({ tone: 'status', message: '已从术语表中删除。' })
      await loadTerms()
    } catch (error) {
      if (!mountedRef.current) return
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : '删除术语失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const visibleTerms = useMemo(() => {
    const query = filterText.trim().toLowerCase()
    if (!query) return terms
    return terms.filter((item) =>
      item.sourceTerm.toLowerCase().includes(query) ||
      item.targetTerm.toLowerCase().includes(query) ||
      (item.note || '').toLowerCase().includes(query)
    )
  }, [filterText, terms])

  return <section className="glossary-pane" aria-labelledby="glossaryPaneTitle">
    <h1 id="glossaryPaneTitle">自定义术语表</h1>
    <p className="sub">统一产品名称、人名与专有名词写法，实时字幕纠偏与 AI 会议纪要都会参考这里。</p>

    {notice && (
      <p
        className={notice.tone === 'error' ? 'glossary-notice error' : 'glossary-notice'}
        id="glossaryStatus"
        role={notice.tone === 'error' ? 'alert' : 'status'}
        aria-live="polite"
      >
        {notice.message}
      </p>
    )}

    <form className="group glossary-form" onSubmit={handleSubmit}>
      <div className="glossary-form-grid">
        <label className="glossary-field">
          <span className="label">易错识别词 / 原词</span>
          <input
            id="glossarySourceInput"
            type="text"
            placeholder="例如：阿里的通义 / speach agent"
            value={sourceTerm}
            disabled={busy || !hasApi}
            onChange={(event) => setSourceTerm(event.currentTarget.value)}
          />
        </label>
        <label className="glossary-field">
          <span className="label">标准写法</span>
          <input
            id="glossaryTargetInput"
            type="text"
            placeholder="例如：通义千问 / Speech-Agent"
            value={targetTerm}
            disabled={busy || !hasApi}
            onChange={(event) => setTargetTerm(event.currentTarget.value)}
          />
        </label>
        <label className="glossary-field glossary-field-note">
          <span className="label">备注（可选）</span>
          <input
            id="glossaryNoteInput"
            type="text"
            placeholder="例如：内部项目代号、参会人姓名"
            value={note}
            disabled={busy || !hasApi}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
      </div>
      <div className="glossary-form-actions">
        <button type="submit" className="primary-btn" id="glossarySubmitBtn" disabled={busy || !hasApi}>
          {editingId ? '保存修改' : '添加术语'}
        </button>
        {editingId && (
          <button type="button" className="secondary-btn" id="glossaryCancelEditBtn" disabled={busy} onClick={resetForm}>
            取消编辑
          </button>
        )}
      </div>
    </form>

    <div className="glossary-toolbar">
      <div className="glossary-search-box">
        <Icon name="search" />
        <input
          id="glossarySearchInput"
          type="search"
          aria-label="筛选术语"
          placeholder="搜索原词、标准写法或备注…"
          value={filterText}
          onChange={(event) => setFilterText(event.currentTarget.value)}
        />
      </div>
      <span className="hint" id="glossaryCountLabel">{visibleTerms.length} 条术语</span>
    </div>

    <div className="group glossary-list" id="glossaryList">
      {!hasApi && (
        <p className="glossary-empty">术语表服务未就绪，请稍后重试。</p>
      )}
      {hasApi && loading && (
        <p className="glossary-empty">正在读取术语表…</p>
      )}
      {hasApi && !loading && visibleTerms.length === 0 && (
        <p className="glossary-empty" id="glossaryEmptyState">
          {terms.length === 0
            ? '还没有添加术语。添加常用专有名词后，实时字幕与会后 AI 纪要会自动优先使用标准写法。'
            : '没有找到匹配的术语，可调整搜索词。'}
        </p>
      )}
      {visibleTerms.map((term) => (
        <div className="glossary-row" key={term.termId} data-term-id={term.termId}>
          <div className="glossary-row-main">
            <div className="glossary-pair">
              <span className="glossary-source">{term.sourceTerm}</span>
              <span className="glossary-arrow" aria-hidden="true">→</span>
              <strong className="glossary-target">{term.targetTerm}</strong>
            </div>
            {term.note && <div className="hint glossary-note-text">{term.note}</div>}
          </div>
          <div className="glossary-row-actions">
            {confirmDeleteId === term.termId ? <>
              <button
                type="button"
                className="secondary-btn danger-btn"
                data-glossary-confirm-delete={term.termId}
                disabled={busy}
                onClick={() => void handleDelete(term.termId)}
              >
                确认删除
              </button>
              <button
                type="button"
                className="link-btn"
                disabled={busy}
                onClick={() => setConfirmDeleteId(null)}
              >
                取消
              </button>
            </> : <>
              <button
                type="button"
                className="icon-inline-btn"
                title="编辑"
                aria-label={`编辑术语 ${term.sourceTerm}`}
                data-glossary-edit={term.termId}
                disabled={busy}
                onClick={() => startEdit(term)}
              >
                <Icon name="edit" />
              </button>
              <button
                type="button"
                className="icon-inline-btn danger-btn"
                title="删除"
                aria-label={`删除术语 ${term.sourceTerm}`}
                data-glossary-delete={term.termId}
                disabled={busy}
                onClick={() => setConfirmDeleteId(term.termId)}
              >
                <Icon name="delete" />
              </button>
            </>}
          </div>
        </div>
      ))}
    </div>

    <p className="note">术语表保存在本机数据库中，可在「AI 纪要模型」设置里开启或关闭“生成纪要和标题时联动自定义术语表”。</p>
  </section>
}
