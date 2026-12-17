type Dict = Record<string, any>

/**
 * 将 SUMMARY_GET / SUMMARY_GENERATE / SUMMARY_UPDATED / MEETING_GET_LIVE_STATE
 * 顶层的 title / tags 与 summary 主体合并成统一视图结构，兼容直接挂载在 summary 上的历史形状。
 */
export function normalizeSummaryPayload (
  payload: Dict | null | undefined,
  sessionFallback?: Dict | null
): Dict | null {
  if (!payload || typeof payload !== 'object') return null
  const hasSummaryField = Object.prototype.hasOwnProperty.call(payload, 'summary')
  const base = hasSummaryField ? payload.summary : payload
  if (!base || typeof base !== 'object') return null
  const title = payload.title ?? base.title ?? sessionFallback?.title ?? null
  const tags = Array.isArray(payload.tags) && payload.tags.length > 0
    ? payload.tags
    : (Array.isArray(base.tags) && base.tags.length > 0
        ? base.tags
        : (Array.isArray(sessionFallback?.tags) ? sessionFallback.tags : []))
  return {
    ...base,
    ...(title ? { title } : {}),
    tags: [...tags]
  }
}

export function formatSummaryForCopy (
  summary: Dict | null | undefined,
  title: string,
  fallbackTags?: string[]
): string {
  const lines: string[] = []
  const effectiveTitle = title || summary?.title || ''
  if (effectiveTitle) lines.push(`# ${effectiveTitle}`)
  const tags = Array.isArray(summary?.tags) && summary.tags.length > 0
    ? summary.tags
    : (Array.isArray(fallbackTags) ? fallbackTags : [])
  if (tags.length > 0) {
    lines.push(`标签：${tags.join('、')}`)
  }
  if (summary?.summaryMarkdown) lines.push('', summary.summaryMarkdown)
  if (Array.isArray(summary?.keyPoints) && summary.keyPoints.length > 0) {
    lines.push('', '## 要点', ...summary.keyPoints.map((item: string) => `- ${item}`))
  }
  if (Array.isArray(summary?.actionItems) && summary.actionItems.length > 0) {
    lines.push('', '## 待办', ...summary.actionItems.map((item: string) => `- [ ] ${item}`))
  }
  return lines.join('\n').trim()
}
