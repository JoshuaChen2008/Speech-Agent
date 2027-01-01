import { Fragment, type ReactElement, type ReactNode } from 'react'

type Alignment = 'left' | 'center' | 'right' | null

interface ListItemNode {
  text: string
  checked: boolean | null
  children: ListBlockNode[]
}

interface ListBlockNode {
  ordered: boolean
  start: number
  items: ListItemNode[]
}

type BlockNode =
  | { type: 'heading', level: number, text: string }
  | { type: 'paragraph', lines: string[] }
  | { type: 'code', lang: string, content: string }
  | { type: 'blockquote', blocks: BlockNode[] }
  | { type: 'hr' }
  | { type: 'list', list: ListBlockNode }
  | { type: 'table', headers: string[], alignments: Alignment[], rows: string[][] }

const HR_PATTERN = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const HEADING_PATTERN = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/
const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/
const BLOCKQUOTE_PATTERN = /^\s{0,3}>\s?(.*)$/
const UNORDERED_LIST_PATTERN = /^(\s*)([-*+])\s+(.*)$/
const ORDERED_LIST_PATTERN = /^(\s*)(\d{1,9})([.)])\s+(.*)$/
const TASK_PREFIX_PATTERN = /^\[([ xX])\]\s+(.*)$/

function expandIndent (rawIndent: string): number {
  let width = 0
  for (const ch of rawIndent) width += ch === '\t' ? 2 : 1
  return width
}

function isSafeHttpUrl (rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function splitTableRow (line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
}

function parseTableDelimiter (line: string): Alignment[] | null {
  if (!line.includes('|')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const alignments: Alignment[] = []
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : (right ? 'right' : (left ? 'left' : null)))
  }
  return alignments
}

function isTableStart (lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false
  const headerLine = lines[index]
  const delimLine = lines[index + 1]
  if (!headerLine.includes('|')) return false
  const alignments = parseTableDelimiter(delimLine)
  if (!alignments) return false
  const headers = splitTableRow(headerLine)
  return headers.length > 0 && headers.length === alignments.length
}

function isListLine (line: string): boolean {
  return UNORDERED_LIST_PATTERN.test(line) || ORDERED_LIST_PATTERN.test(line)
}

function isBlockBoundary (lines: string[], index: number): boolean {
  const line = lines[index]
  if (!line || line.trim().length === 0) return true
  if (FENCE_OPEN_PATTERN.test(line)) return true
  if (HEADING_PATTERN.test(line)) return true
  if (HR_PATTERN.test(line)) return true
  if (BLOCKQUOTE_PATTERN.test(line)) return true
  if (isListLine(line)) return true
  if (isTableStart(lines, index)) return true
  return false
}

function parseList (lines: string[], startIndex: number): { list: ListBlockNode, nextIndex: number } {
  const parseLevel = (index: number, minIndent: number): { list: ListBlockNode, nextIndex: number } => {
    let i = index
    let ordered = false
    let start = 1
    let baseIndent: number | null = null
    const items: ListItemNode[] = []

    while (i < lines.length) {
      const line = lines[i]
      if (line.trim().length === 0) {
        let lookahead = i + 1
        while (lookahead < lines.length && lines[lookahead].trim().length === 0) lookahead += 1
        if (lookahead >= lines.length) {
          i = lookahead
          break
        }
        const nextLine = lines[lookahead]
        const nextUl = UNORDERED_LIST_PATTERN.exec(nextLine)
        const nextOl = ORDERED_LIST_PATTERN.exec(nextLine)
        if (!nextUl && !nextOl) break
        const nextIndent = expandIndent((nextUl ?? nextOl)![1])
        const nextOrdered = Boolean(nextOl)
        if (baseIndent !== null && nextIndent === baseIndent && nextOrdered === ordered) {
          i = lookahead
          continue
        }
        if (baseIndent !== null && nextIndent > baseIndent) {
          i = lookahead
          continue
        }
        break
      }

      const ul = UNORDERED_LIST_PATTERN.exec(line)
      const ol = !ul ? ORDERED_LIST_PATTERN.exec(line) : null
      if (!ul && !ol) {
        if (items.length > 0) {
          const indent = expandIndent(/^(\s*)/.exec(line)![1])
          if (baseIndent !== null && indent > baseIndent && !isBlockBoundary(lines, i)) {
            items[items.length - 1].text += `\n${line.trim()}`
            i += 1
            continue
          }
        }
        break
      }

      const indent = expandIndent((ul ?? ol)![1])
      const lineOrdered = Boolean(ol)

      if (baseIndent === null) {
        if (indent < minIndent) break
        baseIndent = indent
        ordered = lineOrdered
        start = ol ? Number.parseInt(ol[2], 10) || 1 : 1
      } else if (indent < baseIndent) {
        break
      } else if (indent > baseIndent) {
        if (items.length === 0) break
        const nested = parseLevel(i, indent)
        items[items.length - 1].children.push(nested.list)
        i = nested.nextIndex
        continue
      } else if (lineOrdered !== ordered) {
        break
      }

      let itemText = (ul ? ul[3] : ol![4]).trim()
      let checked: boolean | null = null
      if (!lineOrdered) {
        const task = TASK_PREFIX_PATTERN.exec(itemText)
        if (task) {
          checked = task[1].toLowerCase() === 'x'
          itemText = task[2]
        }
      }
      items.push({ text: itemText, checked, children: [] })
      i += 1
    }

    return {
      list: { ordered, start, items },
      nextIndex: i
    }
  }

  return parseLevel(startIndex, 0)
}

function parseBlocks (source: string): BlockNode[] {
  const normalized = source.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks: BlockNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim().length === 0) {
      i += 1
      continue
    }

    const fenceOpen = FENCE_OPEN_PATTERN.exec(line)
    if (fenceOpen) {
      const marker = fenceOpen[1]
      const fenceChar = marker[0]
      const fenceLen = marker.length
      const lang = fenceOpen[2].trim().split(/\s+/)[0] || ''
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') })
      continue
    }

    const heading = HEADING_PATTERN.exec(line)
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        text: (heading[2] || '').trim()
      })
      i += 1
      continue
    }

    if (HR_PATTERN.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    if (BLOCKQUOTE_PATTERN.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const match = BLOCKQUOTE_PATTERN.exec(lines[i])
        if (!match) break
        quoteLines.push(match[1])
        i += 1
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoteLines.join('\n')) })
      continue
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i])
      const alignments = parseTableDelimiter(lines[i + 1])!
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().length > 0 && lines[i].includes('|')) {
        if (FENCE_OPEN_PATTERN.test(lines[i]) || HEADING_PATTERN.test(lines[i]) || BLOCKQUOTE_PATTERN.test(lines[i])) break
        const cells = splitTableRow(lines[i])
        const padded = alignments.map((_, idx) => cells[idx] ?? '')
        rows.push(padded)
        i += 1
      }
      blocks.push({ type: 'table', headers, alignments, rows })
      continue
    }

    if (isListLine(line)) {
      const parsed = parseList(lines, i)
      if (parsed.list.items.length > 0) {
        blocks.push({ type: 'list', list: parsed.list })
        i = parsed.nextIndex
        continue
      }
    }

    const paragraphLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paragraphLines.push(lines[i])
      i += 1
    }
    blocks.push({ type: 'paragraph', lines: paragraphLines })
  }

  return blocks
}

function isWordChar (ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch))
}

function findMatchingDelimiter (text: string, start: number, delim: string, requireWordBoundary: boolean): number {
  const isSingleEmph = delim === '*' || delim === '_'
  const isDoubleEmph = delim === '**' || delim === '__'
  const delimChar = delim[0]
  let i = start
  while (i <= text.length - delim.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') {
      let ticks = 1
      while (text[i + ticks] === '`') ticks += 1
      const close = text.indexOf('`'.repeat(ticks), i + ticks)
      i = close >= 0 ? close + ticks : i + ticks
      continue
    }
    if ((isSingleEmph || isDoubleEmph) && text[i] === delimChar) {
      let run = 1
      while (text[i + run] === delimChar) run += 1
      const before = text[i - 1]
      const after = text[i + run]
      const validInner = i > start && before !== ' ' && before !== '\t'
      const validBoundary = !requireWordBoundary || !isWordChar(after)
      if (isSingleEmph) {
        if (run === 2) {
          i += 2
          continue
        }
        if (validInner && validBoundary) return i + run - 1
        i += run
        continue
      }
      if (run >= 2) {
        if (validInner && validBoundary) return i + run - 2
        i += run
        continue
      }
      i += 1
      continue
    }
    if (text.startsWith(delim, i)) {
      const before = text[i - 1]
      const after = text[i + delim.length]
      const validInner = i > start && before !== ' ' && before !== '\t'
      const validBoundary = !requireWordBoundary || !isWordChar(after)
      if (validInner && validBoundary) return i
    }
    i += 1
  }
  return -1
}

function findBracketEnd (text: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1
      continue
    }
    if (text[i] === '[') depth += 1
    else if (text[i] === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findParenEnd (text: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\n') return -1
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function parseInline (text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let buffer = ''
  let keyCounter = 0

  const flushBuffer = () => {
    if (buffer) {
      nodes.push(buffer)
      buffer = ''
    }
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]

    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1])) {
      buffer += text[i + 1]
      i += 2
      continue
    }

    if (ch === '`') {
      let ticks = 1
      while (text[i + ticks] === '`') ticks += 1
      const marker = '`'.repeat(ticks)
      const close = text.indexOf(marker, i + ticks)
      if (close > i + ticks) {
        flushBuffer()
        let code = text.slice(i + ticks, close)
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        nodes.push(<code key={`${keyPrefix}-c-${keyCounter++}`} className="md-code">{code}</code>)
        i = close + ticks
        continue
      }
      buffer += marker
      i += ticks
      continue
    }

    if ((ch === '!' && text[i + 1] === '[') || ch === '[') {
      const isImage = ch === '!'
      const bracketOpen = isImage ? i + 1 : i
      const bracketClose = findBracketEnd(text, bracketOpen)
      if (bracketClose >= 0 && text[bracketClose + 1] === '(') {
        const parenClose = findParenEnd(text, bracketClose + 1)
        if (parenClose >= 0) {
          const label = text.slice(bracketOpen + 1, bracketClose)
          const rawTarget = text.slice(bracketClose + 2, parenClose).trim()
          const url = rawTarget.replace(/^<([^>]+)>$/, '$1').split(/\s+/)[0] || ''
          flushBuffer()
          if (isImage) {
            if (label) nodes.push(label)
          } else {
            const safeTitle = isSafeHttpUrl(url) && url !== label ? url : undefined
            nodes.push(
              <span key={`${keyPrefix}-l-${keyCounter++}`} className="md-link-text" title={safeTitle}>
                {parseInline(label, `${keyPrefix}-li-${keyCounter}`)}
              </span>
            )
          }
          i = parenClose + 1
          continue
        }
      }
    }

    if (text.startsWith('***', i) && text[i + 3] && text[i + 3] !== ' ') {
      const close = findMatchingDelimiter(text, i + 3, '***', false)
      if (close > i + 3) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(
          <strong key={`${keyPrefix}-bi-${k}`}>
            <em>{parseInline(text.slice(i + 3, close), `${keyPrefix}-bii-${k}`)}</em>
          </strong>
        )
        i = close + 3
        continue
      }
    }

    if (text.startsWith('**', i) && text[i + 2] && text[i + 2] !== ' ') {
      const close = findMatchingDelimiter(text, i + 2, '**', false)
      if (close > i + 2) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(<strong key={`${keyPrefix}-b-${k}`}>{parseInline(text.slice(i + 2, close), `${keyPrefix}-bi-${k}`)}</strong>)
        i = close + 2
        continue
      }
    }

    if (text.startsWith('__', i) && !isWordChar(text[i - 1]) && text[i + 2] && text[i + 2] !== ' ') {
      const close = findMatchingDelimiter(text, i + 2, '__', true)
      if (close > i + 2) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(<strong key={`${keyPrefix}-bu-${k}`}>{parseInline(text.slice(i + 2, close), `${keyPrefix}-bui-${k}`)}</strong>)
        i = close + 2
        continue
      }
    }

    if (text.startsWith('~~', i) && text[i + 2] && text[i + 2] !== ' ') {
      const close = findMatchingDelimiter(text, i + 2, '~~', false)
      if (close > i + 2) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(<del key={`${keyPrefix}-d-${k}`}>{parseInline(text.slice(i + 2, close), `${keyPrefix}-di-${k}`)}</del>)
        i = close + 2
        continue
      }
    }

    if (ch === '*' && text[i + 1] && text[i + 1] !== ' ' && text[i + 1] !== '*') {
      const close = findMatchingDelimiter(text, i + 1, '*', false)
      if (close > i + 1) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(<em key={`${keyPrefix}-em-${k}`}>{parseInline(text.slice(i + 1, close), `${keyPrefix}-emi-${k}`)}</em>)
        i = close + 1
        continue
      }
    }

    if (ch === '_' && !isWordChar(text[i - 1]) && text[i + 1] && text[i + 1] !== ' ' && text[i + 1] !== '_') {
      const close = findMatchingDelimiter(text, i + 1, '_', true)
      if (close > i + 1) {
        flushBuffer()
        const k = keyCounter++
        nodes.push(<em key={`${keyPrefix}-emu-${k}`}>{parseInline(text.slice(i + 1, close), `${keyPrefix}-emui-${k}`)}</em>)
        i = close + 1
        continue
      }
    }

    buffer += ch
    i += 1
  }

  flushBuffer()
  return nodes
}

function renderMultilineInline (lines: string[], keyPrefix: string): ReactNode[] {
  const result: ReactNode[] = []
  lines.forEach((line, index) => {
    if (index > 0) result.push(<br key={`${keyPrefix}-br-${index}`} />)
    result.push(<Fragment key={`${keyPrefix}-ln-${index}`}>{parseInline(line, `${keyPrefix}-in-${index}`)}</Fragment>)
  })
  return result
}

function renderList (list: ListBlockNode, keyPrefix: string): ReactElement {
  const children = list.items.map((item, idx) => {
    const itemLines = item.text.split('\n')
    return (
      <li key={`${keyPrefix}-li-${idx}`} className={item.checked !== null ? 'md-task-item' : undefined}>
        {item.checked !== null && (
          <span
            className={`md-task-box${item.checked ? ' is-checked' : ''}`}
            aria-hidden="true"
          >
            {item.checked ? '✓' : ''}
          </span>
        )}
        {item.checked !== null && (
          <span className="sr-only">{item.checked ? '已完成：' : '未完成：'}</span>
        )}
        <span className="md-li-text">{renderMultilineInline(itemLines, `${keyPrefix}-lit-${idx}`)}</span>
        {item.children.map((sub, subIdx) => (
          <Fragment key={`${keyPrefix}-sub-${idx}-${subIdx}`}>
            {renderList(sub, `${keyPrefix}-sub-${idx}-${subIdx}`)}
          </Fragment>
        ))}
      </li>
    )
  })
  if (list.ordered) {
    return (
      <ol className="md-ol" start={list.start !== 1 ? list.start : undefined}>
        {children}
      </ol>
    )
  }
  return <ul className="md-ul">{children}</ul>
}

function renderBlocks (blocks: BlockNode[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-b-${index}`
    if (block.type === 'heading') {
      const content = parseInline(block.text, `${key}-h`)
      if (block.level <= 1) return <h3 key={key} className="md-h1">{content}</h3>
      if (block.level === 2) return <h4 key={key} className="md-h2">{content}</h4>
      return <h5 key={key} className="md-h3">{content}</h5>
    }
    if (block.type === 'paragraph') {
      return <p key={key} className="md-p">{renderMultilineInline(block.lines, `${key}-p`)}</p>
    }
    if (block.type === 'code') {
      return (
        <pre key={key} className="md-pre">
          <code className="md-code-block" data-lang={block.lang || undefined}>{block.content}</code>
        </pre>
      )
    }
    if (block.type === 'blockquote') {
      return <blockquote key={key} className="md-blockquote">{renderBlocks(block.blocks, `${key}-bq`)}</blockquote>
    }
    if (block.type === 'hr') {
      return <hr key={key} className="md-hr" />
    }
    if (block.type === 'list') {
      return <Fragment key={key}>{renderList(block.list, `${key}-l`)}</Fragment>
    }
    return (
      <div key={key} className="md-table-wrap">
        <table className="md-table">
          <thead>
            <tr>
              {block.headers.map((header, col) => (
                <th key={`${key}-th-${col}`} data-align={block.alignments[col] || undefined}>
                  {parseInline(header, `${key}-thi-${col}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rIdx) => (
              <tr key={`${key}-tr-${rIdx}`}>
                {row.map((cell, col) => (
                  <td key={`${key}-td-${rIdx}-${col}`} data-align={block.alignments[col] || undefined}>
                    {parseInline(cell, `${key}-tdi-${rIdx}-${col}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  })
}

export function normalizeMarkdownItemText (item: unknown): string {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
    return (item as { text: string }).text
  }
  return ''
}

export function InlineMarkdown ({ text }: { text: string }): ReactElement {
  const safeText = typeof text === 'string' ? text : ''
  const lines = safeText.replace(/\r\n?/g, '\n').split('\n')
  return <>{renderMultilineInline(lines, 'inline')}</>
}

export function MarkdownView ({
  content,
  className,
  compact = false
}: {
  content: string
  className?: string
  compact?: boolean
}): ReactElement {
  const blocks = parseBlocks(typeof content === 'string' ? content : '')
  const classes = ['md-view', compact ? 'is-compact' : '', className || ''].filter(Boolean).join(' ')
  return <div className={classes}>{renderBlocks(blocks, 'md')}</div>
}
