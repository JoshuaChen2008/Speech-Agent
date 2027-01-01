'use strict'

;(function toolbarRenderer () {

// @ts-check

/* 工具条窗：命中测试 + 拖动（role=toolbar）+ 从 RuntimeSnapshot 渲染 + 发出用户意图。
   --------------------------------------------------------------------------
   本文件不做状态判断。「这个 phase 该显示什么、哪个按钮该亮」全部在
   ../ui/shared/runtime-view.js 里；这里只负责把视图模型落成 DOM，
   并把点击交给 shell。文件里不允许出现按 phase 分支的逻辑。 */

const { installSprite, iconMarkup } = window.Icons
const { buildRuntimeView } = window.RuntimeView
const { applyAppearance } = window.Appearance
const bindManualWindowDrag = window.ManualWindowDrag?.bindManualWindowDrag || (() => ({
  cancel () {},
  end () {},
  isDragging () { return false }
}))

/* 壳层 API。缺失时降级成空操作：既让本页能在纯浏览器里做视觉核对，
   也让 preload 万一没挂上时工具条仍然渲染得出来，而不是留一个空白窗难以排查。
   ⚠ 不能叫 shell —— preload 的 contextBridge 已经占了这个全局名，
   顶层 const 同名会直接 SyntaxError，整个 renderer 白屏。 */
const bridge: any = window.shell || {
  mouseThrough () {}, dragStart () {}, dragEnd () {},
  lockToggle () {}, action () {},
  onInteractionSync () {}, onLock () {}, onConfig () {}, onSnapshot () {}, onAudioLevel () {}, onRefinementNotice () {},
  getToolbarLayoutContext () { return Promise.reject(new Error('no shell')) },
  reportToolbarLayout () {},
  command () { return Promise.reject(new Error('no shell')) },
  getLock () { return Promise.reject(new Error('no shell')) },
  getConfig () { return Promise.reject(new Error('no shell')) },
  getSnapshot () { return Promise.reject(new Error('no shell')) },
  getRefinementNotice () { return Promise.reject(new Error('no shell')) },
  getAudioDevices () { return Promise.reject(new Error('no shell')) },
  refreshAudioDevices () { return Promise.reject(new Error('no shell')) },
  selectAudioDevice () { return Promise.reject(new Error('no shell')) },
  onAudioDevicesChanged () {}
}

function requireElement (id: string): HTMLElement {
  const element = document.getElementById(id)
  if (!element) throw new Error(`toolbar renderer element is missing: ${id}`)
  return element
}

const wrap = requireElement('wrap')
const toolbar = requireElement('toolbar')
const grip = requireElement('grip')
const statusHost = requireElement('status')
const audioSourceHost = document.getElementById('audioSource')
const commandHost = requireElement('commands')
const windowControlHost = requireElement('windowControls')

let locked = false
let closeToTray = false
let dragging = false
let ignoring: boolean | null = null
let lastX = 0, lastY = 0
let localPointerValid = false
let interactionGeneration = 0
let interactionPhase = 'resume'
let snapshot = window.FIXTURES.runtime.unavailable
let runtimeSnapshotAccepted = false
let commandPending = false
let commandFailure: any | null = null
let audioDevices: any | null = null
let audioDevicesRevision = 0
let sourcePanelOpen = false
let sourceSwitchPending = false
let refinementNotice: any | null = null
let toolbarLayoutGeneration = 0
let toolbarLayoutObserver: ResizeObserver | null = null
let toolbarLayoutMutationObserver: MutationObserver | null = null
let toolbarLayoutPending: {
  force: boolean,
  frame: number | null,
  timer: ReturnType<typeof setTimeout> | null
} | null = null
let toolbarLayoutDisposed = false
let lastToolbarLayoutKey = ''
let toolbarLayoutRetryTimer: ReturnType<typeof setTimeout> | null = null

// Optional observation only: no extra scheduling, layout reads or IPC reports.
function noteToolbarLayout (stage: string, generation = toolbarLayoutGeneration): void {
  try { bridge.toolbarLayoutDiagnostic?.record(stage, generation) } catch { /* diagnostic isolation */ }
}
noteToolbarLayout('renderer-init')

installSprite(document)
grip.innerHTML = iconMarkup('grip')

// ---------------------------------------------------------------------------
// 工具条实际轮廓：只上报现有 #toolbar.toolbar 的外接矩形。
// generation 由主进程签发；reload 前后的 renderer 不能复用旧矩形。
// ---------------------------------------------------------------------------
function cancelToolbarLayoutReport () {
  const pending = toolbarLayoutPending
  toolbarLayoutPending = null
  if (!pending) return
  if (pending.timer !== null) clearTimeout(pending.timer)
  if (pending.frame !== null) cancelAnimationFrame(pending.frame)
}

function queueToolbarLayoutReport (force = false) {
  if (toolbarLayoutDisposed) return
  if (toolbarLayoutGeneration <= 0) {
    noteToolbarLayout('queue-no-generation')
    return
  }
  if (toolbarLayoutPending) {
    toolbarLayoutPending.force ||= force
    noteToolbarLayout('queue-pending')
    return
  }
  const pending = { force, frame: null as number | null, timer: null as ReturnType<typeof setTimeout> | null }
  toolbarLayoutPending = pending
  noteToolbarLayout('queued')
  const reportCurrentContour = (fromFrame: boolean) => {
    // Identity is checked before cancellation: a late callback cannot settle a newer queue.
    if (toolbarLayoutPending !== pending) return
    cancelToolbarLayoutReport()
    if (fromFrame) noteToolbarLayout('raf-ran')
    const measured = measureToolbarContour()
    toolbarRawRect = measured.raw
    toolbarRect = measured.quantized
    const report = {
      generation: toolbarLayoutGeneration,
      rect: { ...measured.raw }
    }
    const key = JSON.stringify(report)
    if (!pending.force && key === lastToolbarLayoutKey) {
      noteToolbarLayout('deduplicated')
      return
    }
    lastToolbarLayoutKey = key
    bridge.reportToolbarLayout(report)
  }
  // Chromium can stop delivering frames after reload while timers and IPC still run.
  // Each coalesced report gets one bounded timer independent of its animation frame.
  pending.timer = setTimeout(() => reportCurrentContour(false), 100)
  pending.frame = requestAnimationFrame(() => reportCurrentContour(true))
}

async function initToolbarLayout () {
  if (typeof bridge.getToolbarLayoutContext !== 'function' ||
      typeof bridge.reportToolbarLayout !== 'function') {
    noteToolbarLayout('bridge-missing')
    return
  }
  try {
    noteToolbarLayout('context-requested')
    const context = await bridge.getToolbarLayoutContext()
    if (toolbarLayoutDisposed) return
    if (!context || !Number.isSafeInteger(context.generation) || context.generation <= 0) {
      noteToolbarLayout('context-invalid')
      return
    }
    toolbarLayoutGeneration = context.generation
    noteToolbarLayout('context-valid')
    /* 观察者已在命中测试一节建好（它同时给命中矩形标脏）。generation 到位前
       queueToolbarLayoutReport 自行短路，所以这里只补一次首报。 */
    queueToolbarLayoutReport()
    // 导航/reload 后的首帧可能早于最终样式与字体布局。主进程会对该帧
    // fail closed 到 fallback；稳定后强制补报一次，不能被 renderer 去重吞掉。
    toolbarLayoutRetryTimer = setTimeout(() => {
      noteToolbarLayout('retry-fired')
      queueToolbarLayoutReport(true)
    }, 100)
    noteToolbarLayout('retry-scheduled')
  } catch { noteToolbarLayout('context-failed') /* browser preview or invalidated navigation */ }
}

window.addEventListener('beforeunload', () => {
  noteToolbarLayout('unload')
  toolbarLayoutDisposed = true
  cancelHitFrame()
  cancelToolbarLayoutReport()
  if (toolbarLayoutObserver) toolbarLayoutObserver.disconnect()
  if (toolbarLayoutMutationObserver) toolbarLayoutMutationObserver.disconnect()
  if (toolbarLayoutRetryTimer) clearTimeout(toolbarLayoutRetryTimer)
})

// ---------------------------------------------------------------------------
// 运行状态来源
//
// 订阅先于 get，随后用 revision 去重，避免 renderer reload 时的 get/on 竞态。
// ---------------------------------------------------------------------------
function currentSnapshot () {
  return snapshot
}

/** @param {string} name */
async function runCommand (name: string): Promise<void> {
  if (commandPending) return
  commandPending = true
  commandFailure = null
  render()
  try {
    const result = await bridge.command(name)
    if (!result.ok) commandFailure = result
  } catch {
    commandFailure = { message: '操作未成功，请重试' }
  } finally {
    commandPending = false
    render()
  }
}

const SUPPORTED: Record<string, () => unknown> = {
  start: () => runCommand('start'),
  pause: () => runCommand('pause'),
  resume: () => runCommand('resume'),
  stop: () => runCommand('stop'),
  retry: () => runCommand('retry'),
  'open-settings': () => bridge.action('open-settings'),
  'open-audio-settings': () => {
    closeSourcePanel(false)
    bridge.action('open-audio-settings')
  },
  'open-model-manager': () => bridge.action('open-model-manager'),
  'audio-source-toggle': () => toggleSourcePanel(),
  'audio-source-cancel': () => closeSourcePanel(true),
  'audio-source-switch-dual': () => { void handleSourceSwitch('dual', false) },
  'audio-source-switch-loopback': () => { void handleSourceSwitch('loopback', false) },
  'audio-source-switch-mic': () => { void handleSourceSwitch('mic', false) },
  'audio-source-stop-switch-dual': () => { void handleSourceSwitch('dual', true) },
  'audio-source-stop-switch-loopback': () => { void handleSourceSwitch('loopback', true) },
  'audio-source-stop-switch-mic': () => { void handleSourceSwitch('mic', true) },
  history: () => bridge.action('history'),
  'dismiss-refinement-notice': () => bridge.action('dismiss-refinement-notice'),
  lock: () => bridge.lockToggle(),
  settings: () => bridge.action('settings'),
  minimize: () => bridge.action('minimize'),
  close: () => bridge.action('close')
}
const UNSUPPORTED_REASON = '此功能暂不支持'

// ---------------------------------------------------------------------------
// DOM 小工具
// ---------------------------------------------------------------------------
/** @param {string} tag @param {string | null=} className @param {string=} text */
function el (tag: string, className?: string | null, text?: string): HTMLElement {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {string} name @param {string=} extraClass */
function iconEl (name: string, extraClass?: string): SVGElement {
  const holder = el('span')
  holder.innerHTML = iconMarkup(name)
  const svg = holder.firstChild as SVGElement | null
  if (!svg) throw new Error(`toolbar icon is missing: ${name}`)
  if (extraClass) svg.classList.add(extraClass)
  return svg
}

function setAttr (node: Element, name: string, value: string | null): void {
  if (value === null) {
    if (node.getAttribute(name) !== null) node.removeAttribute?.(name)
    return
  }
  if (node.getAttribute(name) !== value) node.setAttribute(name, value)
}

function setData (node: HTMLElement, key: string, value: string | undefined): void {
  if (value === undefined) {
    if (node.dataset[key] !== undefined) delete node.dataset[key]
    return
  }
  if (node.dataset[key] !== value) node.dataset[key] = value
}

function removeNode (parent: Element, child: ChildNode): void {
  if (typeof parent.removeChild === 'function') {
    parent.removeChild(child)
    return
  }
  const children = (parent as any).children
  if (Array.isArray(children)) {
    const index = children.indexOf(child)
    if (index >= 0) children.splice(index, 1)
    ;(child as any).parent = null
  }
}

function insertNodeBefore (parent: Element, child: ChildNode, reference: ChildNode | null): void {
  if (typeof parent.insertBefore === 'function') {
    parent.insertBefore(child, reference)
    return
  }
  const children = (parent as any).children
  if (Array.isArray(children)) {
    const existing = children.indexOf(child)
    if (existing >= 0) children.splice(existing, 1)
    if (reference) {
      const refIndex = children.indexOf(reference)
      if (refIndex >= 0) {
        children.splice(refIndex, 0, child)
        ;(child as any).parent = parent
        return
      }
    }
    parent.appendChild(child)
  }
}

function replaceNode (parent: Element, nextChild: ChildNode, prevChild: ChildNode): void {
  if (typeof parent.replaceChild === 'function') {
    parent.replaceChild(nextChild, prevChild)
    return
  }
  const children = (parent as any).children
  if (Array.isArray(children)) {
    const index = children.indexOf(prevChild)
    if (index >= 0) {
      children[index] = nextChild
      ;(prevChild as any).parent = null
      ;(nextChild as any).parent = parent
      return
    }
  }
  parent.appendChild(nextChild)
}

function syncChildList (container: Element, desired: Element[]): void {
  const keep = new Set(desired)
  for (let i = container.children.length - 1; i >= 0; i -= 1) {
    const child = container.children[i]
    if (!keep.has(child)) removeNode(container, child)
  }
  for (let i = 0; i < desired.length; i += 1) {
    const target = desired[i]
    const current = container.children[i] || null
    if (current === target) continue
    insertNodeBefore(container, target, current)
  }
}

type ButtonSlotMeta = {
  iconName: string
  iconNode: SVGElement | null
  labelNode: HTMLElement | null
}

const buttonMeta = new WeakMap<HTMLButtonElement, ButtonSlotMeta>()

function createCommandButton (): HTMLButtonElement {
  const button = el('button', 'act') as HTMLButtonElement
  buttonMeta.set(button, { iconName: '', iconNode: null, labelNode: null })
  return button
}

/**
 * 增量更新一个命令按钮，复用既有 <button> 节点避免悬停点击与键盘焦点丢失。
 * 禁用有两种来源，都必须说明白：
 *   - 运行时能力不允许（reason 来自 capabilities.limitations / lastError）
 *   - 骨架阶段壳层没接（UNSUPPORTED_REASON）
 */
function patchCommandButton (
  button: HTMLButtonElement,
  spec: any,
  extraClass?: string | null,
  options?: {
    tone?: string | null,
    pressed?: string | null,
    expanded?: string | null,
    haspopup?: string | null,
    labelClass?: string | null
  }
): HTMLButtonElement {
  let meta = buttonMeta.get(button)
  if (!meta) {
    meta = { iconName: '', iconNode: null, labelNode: null }
    buttonMeta.set(button, meta)
  }

  const nextClass = 'act' + (extraClass ? ' ' + extraClass : '')
  if (button.className !== nextClass) button.className = nextClass
  setData(button, 'act', spec.act)
  setData(button, 'tone', options?.tone ?? undefined)

  if (meta.iconName !== spec.icon || !meta.iconNode) {
    const nextIcon = iconEl(spec.icon)
    const attached = meta.iconNode && (meta.iconNode.parentNode === button || (meta.iconNode as any).parent === button)
    if (attached && meta.iconNode) replaceNode(button, nextIcon, meta.iconNode)
    else insertNodeBefore(button, nextIcon, button.children[0] || null)
    meta.iconName = spec.icon
    meta.iconNode = nextIcon
  }

  const wantLabel = Boolean(spec.label && spec.showLabel)
  if (wantLabel) {
    const nextLabelClass = options?.labelClass || ''
    if (!meta.labelNode) {
      meta.labelNode = el('span', nextLabelClass || null, spec.label)
      button.appendChild(meta.labelNode)
    } else {
      if (meta.labelNode.className !== nextLabelClass) meta.labelNode.className = nextLabelClass
      if (meta.labelNode.textContent !== spec.label) meta.labelNode.textContent = spec.label
    }
  } else if (meta.labelNode) {
    removeNode(button, meta.labelNode)
    meta.labelNode = null
  }

  const supported = !!SUPPORTED[spec.act]
  const runtimeCommand = ['start', 'pause', 'resume', 'stop', 'retry'].includes(spec.act)
  const disabled = spec.disabled || !supported || (runtimeCommand && commandPending)
  const reason = commandPending && runtimeCommand
    ? '正在处理'
    : (spec.disabled ? spec.reason : (supported ? null : UNSUPPORTED_REASON))
  const nextAriaLabel = reason ? spec.ariaLabel + '（' + reason + '）' : spec.ariaLabel
  const nextTitle = reason || spec.label || spec.ariaLabel

  if (button.disabled !== disabled) button.disabled = disabled
  if (button.getAttribute('aria-label') !== nextAriaLabel) button.setAttribute('aria-label', nextAriaLabel)
  if (button.title !== nextTitle) button.title = nextTitle
  if (options?.pressed !== undefined) setAttr(button, 'aria-pressed', options.pressed)
  if (options?.expanded !== undefined) setAttr(button, 'aria-expanded', options.expanded)
  if (options?.haspopup !== undefined) setAttr(button, 'aria-haspopup', options.haspopup)
  return button
}

// ---------------------------------------------------------------------------
// 渲染（增量 DOM patch：复用已有节点，避免重渲染丢失焦点与触发冗余轮廓重报）
// ---------------------------------------------------------------------------
/** 过渡态才转圈；listening 是可能持续两小时的稳态，不给无限动画。 */
const SPIN: Record<string, string> = { spinner: 'cw', recover: 'ccw' }

let statusIconName = ''
let statusIconNode: SVGElement | null = null
const statusMessageNode = el('span', 'status-message', '')
const statusButtons = new Map<string, HTMLButtonElement>()
const audioSourceButtons = new Map<string, HTMLButtonElement>()
const commandButtons = new Map<string, HTMLButtonElement>()
const windowControlButtons = new Map<string, HTMLButtonElement>()
const sourceLevelNode = el('span', 'audio-source-level')
const sourceLevelFillNode = el('span', 'audio-source-level-fill')
const sourceLevelSecondaryFillNode = el('span', 'audio-source-level-fill-secondary')
sourceLevelNode.setAttribute('aria-hidden', 'true')
sourceLevelNode.dataset.active = 'off'
sourceLevelNode.dataset.dual = 'off'
sourceLevelFillNode.dataset.level = '0'
sourceLevelSecondaryFillNode.dataset.level = '0'
sourceLevelNode.appendChild(sourceLevelFillNode)
sourceLevelNode.appendChild(sourceLevelSecondaryFillNode)

function reuseButton (store: Map<string, HTMLButtonElement>, key: string): HTMLButtonElement {
  let button = store.get(key)
  if (!button) {
    button = createCommandButton()
    store.set(key, button)
  }
  return button
}

/**
 * 状态区。
 * quiet 只渲染图标 —— 形状加色调足够区分状态，条保持极简，少遮字幕。
 * attention 才带出一行说明，因为 unavailable / recovering / error 的信息量
 * 压不进一个图标。文字取自后端，不在这里编。
 *
 * 图标是装饰性的（aria-hidden），语义全部挂在 .status 的 aria-label 上，
 * 所以 quiet 模式下屏幕阅读器读到的信息没有任何缩水。
 */
/** @param {any} view */
function renderStatus (view: any): string {
  let isRefinement = false
  let nextTone = view.status.tone
  let nextEmphasis = view.status.emphasis
  let nextAriaLabel = view.status.ariaLabel
  let nextIconName = view.status.icon
  let nextSpin: string | undefined = SPIN[view.status.icon]
  let nextMessage = view.status.emphasis === 'attention' ? view.status.message : ''
  let nextMessageTitle = view.status.ariaLabel
  const actionButtons: HTMLButtonElement[] = []
  const actionSignatureParts: string[] = []

  if (refinementNotice) {
    isRefinement = true
    nextTone = 'warn'
    nextEmphasis = 'attention'
    nextAriaLabel = `${refinementNotice.message}；可查看历史或关闭提示`
    nextIconName = 'alert'
    nextSpin = undefined
    nextMessage = refinementNotice.message
    nextMessageTitle = refinementNotice.message
    const historyButton = patchCommandButton(reuseButton(statusButtons, 'refinement-history'), {
      act: 'history',
      icon: 'history',
      label: '查看历史',
      showLabel: true,
      ariaLabel: `查看本次会话历史：${refinementNotice.message}`,
      disabled: false,
      reason: null
    }, 'notice-history')
    const dismissButton = patchCommandButton(reuseButton(statusButtons, 'refinement-dismiss'), {
      act: 'dismiss-refinement-notice',
      icon: 'close',
      label: '关闭提示',
      showLabel: false,
      ariaLabel: '关闭精修状态提示',
      disabled: false,
      reason: null
    }, 'notice-dismiss')
    actionButtons.push(historyButton, dismissButton)
    actionSignatureParts.push('refinement-history', 'refinement-dismiss')
  }

  if (commandFailure) {
    nextMessage = commandFailure.message
    nextMessageTitle = commandFailure.message
    nextTone = 'danger'
    nextEmphasis = 'attention'
    if (commandFailure.nextAction === 'open-settings') {
      const settingsButton = patchCommandButton(reuseButton(statusButtons, 'command-failure-settings'), {
        act: 'open-audio-settings',
        icon: 'settings',
        label: '打开设置',
        showLabel: true,
        ariaLabel: '打开音频来源设置',
        disabled: false,
        reason: null
      }, 'notice-history')
      actionButtons.push(settingsButton)
      actionSignatureParts.push('command-failure-settings')
    }
  }

  if (statusHost.classList.contains('refinement-notice') !== isRefinement) {
    statusHost.classList.toggle('refinement-notice', isRefinement)
  }
  setData(statusHost, 'tone', nextTone)
  setData(statusHost, 'emphasis', nextEmphasis)
  setAttr(statusHost, 'aria-label', nextAriaLabel)

  if (statusIconName !== nextIconName || !statusIconNode) {
    statusIconNode = iconEl(nextIconName, 'status-icon')
    statusIconName = nextIconName
  }
  setData(statusIconNode as unknown as HTMLElement, 'spin', nextSpin)

  if (statusMessageNode.textContent !== nextMessage) statusMessageNode.textContent = nextMessage
  if (statusMessageNode.title !== nextMessageTitle) statusMessageNode.title = nextMessageTitle

  syncChildList(statusHost, [statusIconNode, statusMessageNode, ...actionButtons])
  return `${isRefinement ? 1 : 0}|${nextEmphasis}|${nextMessage}|${actionSignatureParts.join(',')}`
}

/** @param {any} view */
function renderCommands (view: any): string {
  const desired: HTMLButtonElement[] = []
  const signatureParts: string[] = []

  const appendCommand = (key: string, spec: any, extraClass?: string | null, tone?: string | null) => {
    const iconOnlySpec = { ...spec, showLabel: false }
    const button = patchCommandButton(reuseButton(commandButtons, key), iconOnlySpec, extraClass, { tone })
    desired.push(button)
    signatureParts.push(`${key}:`)
  }

  appendCommand(`act:${view.primary.act}`, view.primary)
  view.secondary.forEach((action: any) => appendCommand(`act:${action.act}`, action))

  if (view.nextAction) {
    appendCommand(`cta:${view.nextAction.action}`, {
      act: view.nextAction.action,
      icon: view.nextAction.icon,
      label: view.nextAction.label,
      /* 文字降级成 tooltip，只留带 tone 底色的图标 —— 它仍是一排中性图标键里
         唯一带色块的那个，不至于沉没 */
      showLabel: false,
      ariaLabel: view.nextAction.label + '：' + view.nextAction.message,
      disabled: false,
      reason: null
    }, 'act-cta', view.status.tone)
  }

  syncChildList(commandHost, desired)
  return signatureParts.join(',')
}

const WINDOW_CONTROLS = [
  { act: 'history', icon: 'history', label: '字幕记录' },
  { act: 'lock', icon: 'unlock', label: '锁定字幕', toggle: true },
  { act: 'settings', icon: 'settings', label: '设置' },
  { act: 'minimize', icon: 'minimize', label: '最小化' },
  { act: 'close', icon: 'close', label: '退出应用', danger: true }
]

function renderWindowControls () {
  const desired: HTMLButtonElement[] = []
  for (const item of WINDOW_CONTROLS) {
    const isClose = item.act === 'close'
    const icon = item.act === 'lock' ? (locked ? 'lock' : 'unlock') : item.icon
    const label = isClose
      ? (closeToTray ? '关闭窗口（最小化到托盘）' : '退出应用')
      : item.label
    const danger = isClose ? !closeToTray : Boolean(item.danger)
    const button = patchCommandButton(reuseButton(windowControlButtons, item.act), {
      act: item.act,
      /* 锁定是唯一名称稳定的真 toggle，形状随状态换，aria-pressed 也只给它 */
      icon,
      label,
      showLabel: false,
      ariaLabel: label,
      disabled: false,
      reason: null
    }, danger ? 'act-danger' : null, item.toggle ? { pressed: String(locked) } : undefined)
    desired.push(button)
  }
  syncChildList(windowControlHost, desired)
}

function shortenDeviceLabel (label: string): string {
  const trimmed = String(label || '').trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/\s*\([^)]*\)\s*$/u, '').trim()
  return stripped || trimmed
}

/* 与 src/contracts/audio-devices.js 的 AUDIO_ACTIVITY_THRESHOLDS.rms 对齐 */
function visualLevelStep (level: number, showLevel: boolean, sourceId: 'loopback' | 'mic' = 'loopback'): string {
  const floor = sourceId === 'mic' ? 0.0015 : 0.00025
  if (!showLevel || level < floor) return '0'
  const scaled = Math.min(1, Math.pow(level, 0.55))
  return String(Math.max(1, Math.min(10, Math.round(scaled * 10))))
}

function resolveAudioSourceInfo (view: any) {
  const derived = view.audioSource || null
  const activeKind: 'loopback' | 'mic' | 'dual' | null =
    derived?.id === 'dual' || derived?.id === 'mic' || derived?.id === 'loopback'
      ? derived.id
      : (audioDevices?.selectedKind === 'dual' || audioDevices?.selectedKind === 'mic' || audioDevices?.selectedKind === 'loopback'
          ? audioDevices.selectedKind
          : null)
  const canonicalLabel = activeKind === 'dual'
    ? '会议双路'
    : activeKind === 'mic'
      ? '麦克风'
      : activeKind === 'loopback'
        ? '系统音频'
        : (derived?.label || '音频来源')
  const icon = activeKind === 'dual' ? 'dual' : (activeKind === 'mic' ? 'mic' : 'speaker')
  const canSwitchDirectly = derived ? Boolean(derived.canSwitchSourceDirectly) : true
  const canStopToSwitch = derived ? Boolean(derived.canStopToSwitch) : false
  const canInteract = derived ? Boolean(derived.canInteract) : true
  const switchDisabledReason: string | null = derived ? (derived.switchDisabledReason || null) : null
  const showLevel = derived ? Boolean(derived.showLevel) : false
  const rawLevel = derived ? Number(derived.level) : 0
  const level = showLevel && Number.isFinite(rawLevel) ? Math.max(0, Math.min(1, rawLevel)) : 0
  const levels = {
    loopback: showLevel && Number.isFinite(Number(derived?.levels?.loopback)) ? Math.max(0, Math.min(1, Number(derived.levels.loopback))) : level,
    mic: showLevel && Number.isFinite(Number(derived?.levels?.mic)) ? Math.max(0, Math.min(1, Number(derived.levels.mic))) : 0
  }

  let shortDevice = ''
  let fullDevice = ''
  let deviceMissing = false

  const resolveEndpointText = (kind: 'loopback' | 'mic') => {
    const savedId = audioDevices?.selected?.[kind] ?? null
    const kindDevices = audioDevices.devices.filter((item: any) => item.kind === kind)
    const defaultDevice = kindDevices.find((item: any) => item.isDefault) || null
    if (savedId === null) {
      return {
        shortLabel: '默认',
        fullLabel: defaultDevice?.label ? `跟随系统默认（${defaultDevice.label}）` : '跟随系统默认',
        missing: false
      }
    }
    const matched = kindDevices.find((item: any) => item.endpointId === savedId) || null
    if (matched) {
      return {
        shortLabel: shortenDeviceLabel(matched.label) || matched.label,
        fullLabel: matched.label,
        missing: false
      }
    }
    return {
      shortLabel: '设备不可用',
      fullLabel: '已保存设备当前不可用',
      missing: true
    }
  }

  if (activeKind === 'dual' && audioDevices && Array.isArray(audioDevices.devices)) {
    const lbInfo = resolveEndpointText('loopback')
    const micInfo = resolveEndpointText('mic')
    deviceMissing = lbInfo.missing || micInfo.missing
    shortDevice = deviceMissing ? '设备不可用' : '对方+我'
    fullDevice = `系统音频=${lbInfo.fullLabel}，麦克风=${micInfo.fullLabel}；建议佩戴耳机以防回声`
  } else if ((activeKind === 'loopback' || activeKind === 'mic') && audioDevices && Array.isArray(audioDevices.devices)) {
    const info = resolveEndpointText(activeKind)
    shortDevice = info.shortLabel
    fullDevice = info.fullLabel
    deviceMissing = info.missing
  }

  const capsuleText = shortDevice ? `${canonicalLabel} · ${shortDevice}` : canonicalLabel
  const stateHint = !canInteract
    ? (switchDisabledReason || '当前暂不可切换音频来源')
    : canStopToSwitch
      ? '会话进行中，点击可停止并切换音源'
      : '点击切换音频来源或打开设备设置'
  const fullSummary = fullDevice
    ? `${canonicalLabel}：${fullDevice}（${stateHint}）`
    : (activeKind === 'dual'
        ? `${canonicalLabel}（建议佩戴耳机以防回声；${stateHint}）`
        : `${canonicalLabel}（${stateHint}）`)

  return {
    activeKind,
    canonicalLabel,
    icon,
    capsuleText,
    fullSummary,
    deviceMissing,
    canSwitchDirectly,
    canStopToSwitch,
    canInteract,
    switchDisabledReason,
    showLevel,
    level,
    levels
  }
}

function toggleSourcePanel (): void {
  const view = buildRuntimeView(currentSnapshot())
  const info = resolveAudioSourceInfo(view)
  if (!info.canInteract || sourceSwitchPending || commandPending) return
  sourcePanelOpen = !sourcePanelOpen
  render()
  if (sourcePanelOpen && audioSourceHost) {
    const firstFocusable = Array.from(audioSourceHost.children).find(
      (child) => !(child as HTMLButtonElement).disabled && typeof (child as HTMLElement).focus === 'function'
    ) as HTMLElement | undefined
    firstFocusable?.focus()
  }
}

function closeSourcePanel (restoreFocus: boolean): void {
  if (!sourcePanelOpen) return
  sourcePanelOpen = false
  render()
  if (restoreFocus) {
    const trigger = audioSourceButtons.get('trigger')
    if (trigger && typeof trigger.focus === 'function') trigger.focus()
  }
}

async function handleSourceSwitch (targetKind: 'loopback' | 'mic' | 'dual', stopFirst: boolean): Promise<void> {
  if (sourceSwitchPending || commandPending) return
  const view = buildRuntimeView(currentSnapshot())
  const info = resolveAudioSourceInfo(view)
  if (!stopFirst) {
    if (!info.canSwitchDirectly) {
      closeSourcePanel(true)
      return
    }
    if (info.activeKind === targetKind) {
      closeSourcePanel(true)
      return
    }
  } else {
    if (!info.canStopToSwitch || !view.sessionId) {
      closeSourcePanel(true)
      return
    }
  }
  const presetByMode: Record<'loopback' | 'mic' | 'dual', 'meeting' | 'dictation' | 'dual'> = {
    loopback: 'meeting',
    mic: 'dictation',
    dual: 'dual'
  }
  const usePresetApi = typeof bridge.selectPreset === 'function'
  if (targetKind === 'dual' && !usePresetApi) {
    closeSourcePanel(false)
    bridge.action('open-audio-settings')
    return
  }
  if (!usePresetApi && typeof bridge.selectAudioDevice !== 'function') {
    closeSourcePanel(false)
    bridge.action('open-audio-settings')
    return
  }
  sourceSwitchPending = true
  commandFailure = null
  render()
  try {
    let result: any
    if (usePresetApi) {
      result = await bridge.selectPreset(
        stopFirst
          ? { preset: presetByMode[targetKind], expectedSessionId: view.sessionId }
          : { preset: presetByMode[targetKind] }
      )
    } else {
      const endpointId = audioDevices?.selected?.[targetKind as 'loopback' | 'mic'] ?? null
      const request = stopFirst
        ? { kind: targetKind, endpointId, expectedSessionId: view.sessionId }
        : { kind: targetKind, endpointId }
      result = await bridge.selectAudioDevice(request)
    }
    if (!result?.ok) {
      sourcePanelOpen = false
      commandFailure = result || { message: '切换音频来源失败，请重试' }
    } else {
      sourcePanelOpen = false
      if (audioDevices) {
        audioDevices = { ...audioDevices, selectedKind: targetKind }
      }
    }
  } catch {
    sourcePanelOpen = false
    commandFailure = { message: '切换音频来源失败，请重试' }
  } finally {
    sourceSwitchPending = false
    render()
    if (!sourcePanelOpen) {
      const trigger = audioSourceButtons.get('trigger')
      if (trigger && typeof trigger.focus === 'function' && document.activeElement === null) {
        trigger.focus()
      }
    }
  }
}

function renderAudioSource (view: any): string {
  if (!audioSourceHost) return ''
  const info = resolveAudioSourceInfo(view)
  if (sourcePanelOpen && !info.canInteract) sourcePanelOpen = false

  if (!sourcePanelOpen) {
    const trigger = reuseButton(audioSourceButtons, 'trigger')
    const disabled = !info.canInteract || sourceSwitchPending || commandPending
    const reason = sourceSwitchPending
      ? '正在切换音频来源'
      : (!info.canInteract ? info.switchDisabledReason : null)
    patchCommandButton(trigger, {
      act: 'audio-source-toggle',
      icon: info.icon,
      label: info.capsuleText,
      showLabel: false,
      ariaLabel: info.fullSummary,
      disabled,
      reason
    }, 'audio-source-trigger', {
      tone: info.deviceMissing ? 'warn' : (info.showLevel ? 'live' : 'neutral'),
      expanded: 'false',
      haspopup: 'true'
    })
    setData(trigger, 'deviceMissing', info.deviceMissing ? 'on' : undefined)
    if (trigger.title !== info.fullSummary) trigger.title = info.fullSummary

    setData(sourceLevelNode, 'active', info.showLevel ? 'on' : 'off')
    setData(sourceLevelNode, 'dual', info.activeKind === 'dual' ? 'on' : 'off')
    setData(sourceLevelFillNode, 'level', visualLevelStep(
      info.activeKind === 'dual' ? info.levels.loopback : info.level,
      info.showLevel,
      info.activeKind === 'mic' ? 'mic' : 'loopback'
    ))
    setData(sourceLevelSecondaryFillNode, 'level', visualLevelStep(
      info.levels.mic,
      info.showLevel && info.activeKind === 'dual',
      'mic'
    ))
    if (sourceLevelNode.parentNode !== trigger && (sourceLevelNode as any).parent !== trigger) {
      trigger.appendChild(sourceLevelNode)
    }

    syncChildList(audioSourceHost, [trigger])
    return `closed|${info.capsuleText}|${info.activeKind || ''}|${info.deviceMissing ? 1 : 0}|${info.showLevel ? 1 : 0}`
  }

  const desired: HTMLButtonElement[] = []
  if (info.canSwitchDirectly) {
    const dualBtn = patchCommandButton(reuseButton(audioSourceButtons, 'idle-dual'), {
      act: 'audio-source-switch-dual',
      icon: 'dual',
      label: '会议双路',
      showLabel: true,
      ariaLabel: '切换为会议双路（系统音频+麦克风，建议佩戴耳机）',
      disabled: sourceSwitchPending || commandPending,
      reason: sourceSwitchPending ? '正在切换音频来源' : null
    }, info.activeKind === 'dual' ? 'audio-source-item is-selected' : 'audio-source-item', {
      pressed: String(info.activeKind === 'dual')
    })
    const loopbackBtn = patchCommandButton(reuseButton(audioSourceButtons, 'idle-loopback'), {
      act: 'audio-source-switch-loopback',
      icon: 'speaker',
      label: '系统音频',
      showLabel: true,
      ariaLabel: '切换为系统音频',
      disabled: sourceSwitchPending || commandPending,
      reason: sourceSwitchPending ? '正在切换音频来源' : null
    }, info.activeKind === 'loopback' ? 'audio-source-item is-selected' : 'audio-source-item', {
      pressed: String(info.activeKind === 'loopback')
    })
    const micBtn = patchCommandButton(reuseButton(audioSourceButtons, 'idle-mic'), {
      act: 'audio-source-switch-mic',
      icon: 'mic',
      label: '麦克风',
      showLabel: true,
      ariaLabel: '切换为麦克风',
      disabled: sourceSwitchPending || commandPending,
      reason: sourceSwitchPending ? '正在切换音频来源' : null
    }, info.activeKind === 'mic' ? 'audio-source-item is-selected' : 'audio-source-item', {
      pressed: String(info.activeKind === 'mic')
    })
    const deviceBtn = patchCommandButton(reuseButton(audioSourceButtons, 'open-settings'), {
      act: 'open-audio-settings',
      icon: 'settings',
      label: '设备…',
      showLabel: true,
      ariaLabel: '打开音频来源设置以选择具体设备',
      disabled: sourceSwitchPending,
      reason: null
    }, 'audio-source-item')
    const cancelBtn = patchCommandButton(reuseButton(audioSourceButtons, 'cancel'), {
      act: 'audio-source-cancel',
      icon: 'close',
      label: '收起',
      showLabel: false,
      ariaLabel: '收起音频来源选择',
      disabled: false,
      reason: null
    }, 'audio-source-close')
    desired.push(dualBtn, loopbackBtn, micBtn, deviceBtn, cancelBtn)
    syncChildList(audioSourceHost, desired)
    return `open:idle|${info.activeKind || ''}|${sourceSwitchPending ? 1 : 0}`
  }

  const stopChoices: Array<{ kind: 'dual' | 'loopback' | 'mic', act: string, label: string, aria: string }> = info.activeKind === 'dual'
    ? [
        { kind: 'loopback', act: 'audio-source-stop-switch-loopback', label: '停止并切到系统音频', aria: '停止当前会话并切换到系统音频' },
        { kind: 'mic', act: 'audio-source-stop-switch-mic', label: '停止并切到麦克风', aria: '停止当前会话并切换到麦克风' }
      ]
    : info.activeKind === 'mic'
      ? [
          { kind: 'dual', act: 'audio-source-stop-switch-dual', label: '停止并切到双路', aria: '停止当前会话并切换到会议双路' },
          { kind: 'loopback', act: 'audio-source-stop-switch-loopback', label: '停止并切到系统音频', aria: '停止当前会话并切换到系统音频' }
        ]
      : [
          { kind: 'dual', act: 'audio-source-stop-switch-dual', label: '停止并切到双路', aria: '停止当前会话并切换到会议双路' },
          { kind: 'mic', act: 'audio-source-stop-switch-mic', label: '停止并切到麦克风', aria: '停止当前会话并切换到麦克风' }
        ]
  for (const choice of stopChoices) {
    desired.push(patchCommandButton(reuseButton(audioSourceButtons, `stop-${choice.kind}`), {
      act: choice.act,
      icon: 'stop',
      label: sourceSwitchPending ? '正在切换…' : choice.label,
      showLabel: true,
      ariaLabel: choice.aria,
      disabled: sourceSwitchPending || commandPending,
      reason: sourceSwitchPending ? '正在切换音频来源' : null
    }, 'act-text audio-source-confirm', { tone: 'warn' }))
  }
  const deviceBtn = patchCommandButton(reuseButton(audioSourceButtons, 'open-settings'), {
    act: 'open-audio-settings',
    icon: 'settings',
    label: '设备设置',
    showLabel: true,
    ariaLabel: '打开音频来源设置',
    disabled: sourceSwitchPending,
    reason: null
  }, 'audio-source-item')
  const cancelBtn = patchCommandButton(reuseButton(audioSourceButtons, 'cancel'), {
    act: 'audio-source-cancel',
    icon: 'close',
    label: '取消',
    showLabel: false,
    ariaLabel: '取消切换音频来源',
    disabled: false,
    reason: null
  }, 'audio-source-close')
  desired.push(deviceBtn, cancelBtn)
  syncChildList(audioSourceHost, desired)
  return `open:stop|${info.activeKind || 'loopback'}|${sourceSwitchPending ? 1 : 0}`
}

let lastContourSignature = ''

function render () {
  const view = buildRuntimeView(currentSnapshot())
  const statusSignature = renderStatus(view)
  const audioSourceSignature = renderAudioSource(view)
  const commandSignature = renderCommands(view)
  renderWindowControls()
  const compactSource = Boolean(
    refinementNotice ||
    commandFailure
  )
  /* 需要用户介入时条不允许隐身（带着说明和下一步出口，必须看得见） */
  setData(wrap, 'attention', (commandFailure || refinementNotice || view.status.emphasis === 'attention') ? 'on' : 'off')
  setData(wrap, 'running', view?.phase === 'listening' ? 'on' : 'off')
  setData(wrap, 'sourceOpen', sourcePanelOpen ? 'on' : 'off')
  setData(wrap, 'compactSource', compactSource ? 'on' : 'off')
  setAttr(toolbar, 'aria-busy', String(commandPending || sourceSwitchPending))

  const nextSignature = `${locked ? 1 : 0}::${closeToTray ? 1 : 0}::${sourcePanelOpen ? 1 : 0}::${compactSource ? 1 : 0}::${statusSignature}::${audioSourceSignature}::${commandSignature}`
  if (lastContourSignature !== '' && nextSignature !== lastContourSignature) {
    lastContourSignature = nextSignature
    invalidateToolbarRect()
  } else {
    lastContourSignature = nextSignature
  }
}

// ---------------------------------------------------------------------------
// 命中测试：指针在条上 → 实心；否则穿透（窗口比条宽，右对齐留出的空白全部放行）
//
// 穿透状态一翻转，光标就换主人：穿透时由下面那个应用画（网页里就是 I 形），
// 实心时才是本窗的箭头。所以判定每抖一次，用户就看见光标闪一次。
// 轮廓必须和主进程投影完全一致：floor 左/上、ceil 右/下，进入与离开都用
// 同一矩形，不能在轮廓外留下会吃掉字幕拖动的隐形迟滞带。
// mousemove 使用 rAF 合并高频移动；轮廓真变化与 interactionSync 同步重命中。
// ---------------------------------------------------------------------------
let toolbarRect: { left: number, top: number, right: number, bottom: number } | null = null
let toolbarRawRect: { x: number, y: number, width: number, height: number } | null = null

function measureToolbarContour () {
  const measured = toolbar.getBoundingClientRect()
  return {
    raw: {
      x: Number(measured.x),
      y: Number(measured.y),
      width: Number(measured.width),
      height: Number(measured.height)
    },
    quantized: {
      left: Math.floor(measured.left),
      top: Math.floor(measured.top),
      right: Math.ceil(measured.right),
      bottom: Math.ceil(measured.bottom)
    }
  }
}

function sameRawRect (a: typeof toolbarRawRect, b: typeof toolbarRawRect): boolean {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function sameQuantizedRect (a: typeof toolbarRect, b: typeof toolbarRect): boolean {
  return !!a && !!b && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

/* 仅当测得几何矩形或显式尺寸观察真变化时才同步重命中并排队上报，
   避免无关属性/状态重渲染触发冗余强排、mouseThrough IPC 与轮廓重报。 */
function invalidateToolbarRect ({ forceQueue = false } = {}): void {
  const prevRaw = toolbarRawRect
  const prevQuantized = toolbarRect
  const next = measureToolbarContour()
  const changed = !sameRawRect(prevRaw, next.raw) || !sameQuantizedRect(prevQuantized, next.quantized)
  toolbarRawRect = next.raw
  toolbarRect = next.quantized
  if (changed) {
    /* Re-hit synchronously so an expanding toolbar cannot leave one event-loop
       turn where both overlay HWNDs yield a newly covered button/CTA point. */
    applyKnownPointerOrYield(false)
  }
  if (changed || forceQueue) {
    queueToolbarLayoutReport()
  }
}

if (typeof ResizeObserver === 'function') {
  toolbarLayoutObserver = new ResizeObserver(() => invalidateToolbarRect({ forceQueue: true }))
  toolbarLayoutObserver.observe(toolbar)
}
if (typeof MutationObserver === 'function') {
  toolbarLayoutMutationObserver = new MutationObserver(() => invalidateToolbarRect())
  toolbarLayoutMutationObserver.observe(toolbar, {
    attributes: true,
    attributeFilter: ['class', 'hidden', 'style', 'data-emphasis'],
    childList: true,
    characterData: true,
    subtree: true
  })
}

/** @param {number} x @param {number} y @param {boolean=} force */
function applyHit (x: number, y: number, force = false): void {
  if (interactionPhase !== 'resume' || dragging) return
  if (!toolbarRect) {
    const measured = measureToolbarContour()
    toolbarRawRect = measured.raw
    toolbarRect = measured.quantized
  }
  const rect = toolbarRect
  const solid = x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
  const next = !solid
  if (force || next !== ignoring) {
    ignoring = next
    bridge.mouseThrough(next)
  }
}

function applyKnownPointerOrYield (force = false): void {
  if (localPointerValid) {
    applyHit(lastX, lastY, force)
    return
  }
  if (interactionPhase !== 'resume' || dragging || ignoring === true) return
  ignoring = true
  bridge.mouseThrough(true)
}

let hitFrame: number | null = null
let hitRevision = 0
function cancelHitFrame (): void {
  hitRevision += 1
  if (hitFrame === null) return
  if (typeof cancelAnimationFrame === 'function' && hitFrame >= 0) {
    try { cancelAnimationFrame(hitFrame) } catch { /* revision still invalidates the callback */ }
  }
  hitFrame = null
}

function queueHit (): void {
  if (hitFrame !== null || interactionPhase !== 'resume' || dragging) return
  const generation = interactionGeneration
  const revision = hitRevision
  hitFrame = -1
  const frame = requestAnimationFrame(() => {
    if (generation !== interactionGeneration || revision !== hitRevision || interactionPhase !== 'resume') return
    hitFrame = null
    if (localPointerValid) applyHit(lastX, lastY)
  })
  if (hitFrame !== null && revision === hitRevision) hitFrame = frame
}

document.addEventListener('mousemove', (e) => {
  lastX = e.clientX; lastY = e.clientY
  localPointerValid = true
  if (ignoring !== false && toolbarRect && lastX >= toolbarRect.left && lastX < toolbarRect.right &&
      lastY >= toolbarRect.top && lastY < toolbarRect.bottom) {
    applyHit(lastX, lastY)
  } else {
    queueHit()
  }
})
/* 光标一跳跃出整个窗口时不会再有 mousemove。这里不扩大真实轮廓，只负责
   防止离窗后卡在实心态——否则 600×72 的原生视口会挡住下面的应用。 */
document.addEventListener('mouseleave', () => {
  localPointerValid = false
  cancelHitFrame()
  if (interactionPhase !== 'resume' || dragging || ignoring === true) return
  ignoring = true
  bridge.mouseThrough(true)
})

// ---------------------------------------------------------------------------
// 拖动：握把只属于锁定后脱离字幕背景的工具条；嵌入时由字幕卡移动组合。
// renderer 与主进程各自拒绝未锁定的工具条意图，不能只依赖 CSS 隐藏。
// ---------------------------------------------------------------------------
const toolbarDrag = bindManualWindowDrag({
  handle: grip,
  classTarget: toolbar,
  canStart: () => locked,
  onStart: () => bridge.dragStart('toolbar'),
  onEnd: () => bridge.dragEnd(),
  onActiveChange: (active: boolean) => {
    dragging = active
    if (!active) applyKnownPointerOrYield()
  }
})

toolbar.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.isPrimary === false || !Number.isInteger(event.pointerId) ||
      !toolbarDrag.isDragging()) return
  /* A reused mouse pointer id can only follow a sequence whose release escaped
     to the caption HWND. A different primary pointer remains isolated. */
  toolbarDrag.end(event)
  if (toolbarDrag.isDragging()) return
  if (Number.isFinite(event.clientX)) lastX = event.clientX
  if (Number.isFinite(event.clientY)) lastY = event.clientY
  localPointerValid = true
  ignoring = false
  bridge.mouseThrough(false)
}, { capture: true })

/** @param {any} value */
function acceptInteractionSync (value: any): void {
  if (!value || value.schemaVersion !== 1 || !Number.isSafeInteger(value.generation) ||
      value.generation <= 0 || value.generation < interactionGeneration ||
      (value.phase !== 'suspend' && value.phase !== 'resume')) return
  if (value.phase === 'suspend' && Object.keys(value).length !== 3) return
  if (value.phase === 'resume' && (Object.keys(value).length !== 4 || !value.pointer ||
      Object.keys(value.pointer).length !== 2 ||
      !Number.isFinite(value.pointer.x) || !Number.isFinite(value.pointer.y))) return

  const sameGenerationRehit = value.phase === 'resume' && value.generation === interactionGeneration &&
    interactionPhase === 'resume'
  cancelHitFrame()
  interactionGeneration = value.generation
  if (!sameGenerationRehit) {
    interactionPhase = 'suspend'
    toolbarDrag.cancel()
  }
  ignoring = null
  interactionPhase = value.phase
  if (value.phase === 'suspend') {
    localPointerValid = false
    return
  }
  lastX = value.pointer.x
  lastY = value.pointer.y
  localPointerValid = true
  if (sameGenerationRehit && toolbarDrag.isDragging()) {
    ignoring = false
    bridge.mouseThrough(false)
    return
  }
  applyHit(lastX, lastY, true)
}

if (typeof bridge.onInteractionSync === 'function') bridge.onInteractionSync(acceptInteractionSync)

// ---------------------------------------------------------------------------
// 用户意图：只转交，不预判成功。壳层回执到位后（B1 的 CommandResult）
// 才更新状态，这里不做乐观更新。
// ---------------------------------------------------------------------------
toolbar.addEventListener('click', (e) => {
  const target = e.target as Element | null
  const button = target?.closest<HTMLButtonElement>('.act') || null
  if (!button || button.disabled) return
  const action = button.dataset.act
  if (!action) return
  const run = SUPPORTED[action]
  if (run) run()
})

document.addEventListener('keydown', (e: any) => {
  if (e?.key === 'Escape' && sourcePanelOpen) {
    e.preventDefault?.()
    closeSourcePanel(true)
  }
})

// ---------------------------------------------------------------------------
// 状态同步
// ---------------------------------------------------------------------------
let lockRevision = 0

/** @param {boolean} on */
function applyLockState (on: boolean): void {
  const nextLocked = !!on
  const contourChanged = locked !== nextLocked || wrap.dataset.locked !== (nextLocked ? 'on' : 'off')
  toolbarDrag.end()
  locked = nextLocked
  wrap.dataset.locked = locked ? 'on' : 'off'
  render()
  /* data-locked 在 #toolbar 的祖先上，观察 #toolbar 的 MutationObserver 不会
     收到这次属性变化；同步作废轮廓，才能在静止指针下立即收缩/扩张命中。 */
  if (contourChanged) invalidateToolbarRect()
}

async function initLock () {
  bridge.onLock((on: boolean) => {
    lockRevision += 1
    applyLockState(on)
  })
  const requestedAt = lockRevision
  try {
    const on = await bridge.getLock()
    if (lockRevision === requestedAt) applyLockState(on)
  } catch { /* browser preview */ }
}

/** @param {any} next */
function acceptSnapshot (next: any): void {
  if (!next || typeof next.revision !== 'number') return
  /* The preview fixture has its own illustrative revision. It is not part of
     the live coordinator sequence, so the first real snapshot must always
     replace it. Revision ordering only applies after that boundary. */
  if (runtimeSnapshotAccepted && snapshot && next.revision < snapshot.revision) return
  runtimeSnapshotAccepted = true
  snapshot = next
  commandFailure = null
  render()
}

function acceptAudioLevel (event: any): void {
  if (!event || typeof event !== 'object') return
  if (!snapshot || snapshot.sessionId == null || event.sessionId !== snapshot.sessionId) return
  const activeSource = Array.isArray(snapshot.sources)
    ? snapshot.sources.find((source: any) => source && source.id === event.sourceId && source.state === 'active')
    : null
  if (!activeSource) return
  const rawLevel = Number(event.level)
  if (!Number.isFinite(rawLevel)) return
  const clampedLevel = Math.min(1, Math.max(0, rawLevel))
  activeSource.level = clampedLevel
  const isDual = snapshot.sources.filter((source: any) => source && source.state !== 'unavailable').length >= 2
  const sourceKind: 'loopback' | 'mic' = event.sourceId === 'mic' ? 'mic' : 'loopback'
  if (isDual && event.sourceId === 'mic') {
    setData(sourceLevelSecondaryFillNode, 'level', visualLevelStep(clampedLevel, true, 'mic'))
  } else {
    setData(sourceLevelFillNode, 'level', visualLevelStep(clampedLevel, true, sourceKind))
  }
}

async function initRuntime () {
  bridge.onSnapshot(acceptSnapshot)
  bridge.onAudioLevel?.(acceptAudioLevel)
  try { acceptSnapshot(await bridge.getSnapshot()) } catch { /* browser preview */ }
}

let refinementNoticeRevision = 0

/** @param {any} notice */
function acceptRefinementNotice (notice: any): void {
  refinementNoticeRevision += 1
  refinementNotice = notice && notice.kind === 'refinement-fault' ? notice : null
  render()
}

async function initRefinementNotice () {
  bridge.onRefinementNotice(acceptRefinementNotice)
  const requestedAt = refinementNoticeRevision
  try {
    const notice = await bridge.getRefinementNotice()
    if (refinementNoticeRevision === requestedAt) acceptRefinementNotice(notice)
  } catch { /* browser preview */ }
}

/** @param {any} c */
function applyConfig (c: any): void {
  applyAppearance(document.documentElement, c)
  const nextCloseToTray = c?.closeToTray === true
  if (nextCloseToTray !== closeToTray) {
    closeToTray = nextCloseToTray
    render()
  }
}
async function initConfig () {
  try { applyConfig(await bridge.getConfig()) } catch { /* noop */ }
  bridge.onConfig(applyConfig)
}

function acceptAudioDevices (payload: any): void {
  if (!payload || !Array.isArray(payload.devices)) return
  audioDevicesRevision += 1
  audioDevices = payload
  render()
}

async function initAudioDevices () {
  if (typeof bridge.onAudioDevicesChanged === 'function') {
    bridge.onAudioDevicesChanged(acceptAudioDevices)
  }
  if (typeof bridge.getAudioDevices !== 'function') return
  const requestedAt = audioDevicesRevision
  try {
    const result = await bridge.getAudioDevices()
    if (result?.ok && result.value && audioDevicesRevision === requestedAt) {
      acceptAudioDevices(result.value)
    }
  } catch { /* browser preview or legacy mock */ }
}

render()
initLock()
initConfig()
initRuntime()
initAudioDevices()
initRefinementNotice()
initToolbarLayout()

})()

export {}
