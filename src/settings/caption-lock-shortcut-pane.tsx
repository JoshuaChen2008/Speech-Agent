import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import {
  DEFAULT_CAPTION_LOCK_SHORTCUT, KEY_VK, MODIFIERS, canonicalShortcut,
  isCaptionLockShortcut, modifierGroup, normalizePressedKeys, shortcutLabel
} from '../contracts/caption-lock-shortcut.js'
import {
  DEFAULT_DESKTOP_UX_CONFIG,
  canonicalShortcutAccelerator,
  findDesktopShortcutConflicts,
  isDesktopShortcutAccelerator,
  shortcutDisplayLabel
} from '../contracts/desktop-ux.js'

type Dict = Record<string, any>
type Phase = 'idle' | 'preparing' | 'recording' | 'saving'
type DesktopSlot = 'toggleCapture' | 'toggleCaptionVisibility'

function keyboardEventToAccelerator (event: KeyboardEvent<HTMLInputElement>): string | null {
  const code = event.code || ''
  if (['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'].includes(code)) {
    return null
  }
  const mods: string[] = []
  if (event.ctrlKey) mods.push('CommandOrControl')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  if (event.metaKey) mods.push('Super')
  if (mods.length === 0) return null

  let primary = ''
  if (/^Key([A-Z])$/.test(code)) primary = code.slice(3)
  else if (/^Digit([0-9])$/.test(code)) primary = code.slice(5)
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) primary = code
  else if (code === 'Space') primary = 'Space'
  else if (code === 'Enter') primary = 'Enter'
  else if (code === 'Backspace') primary = 'Backspace'
  else if (code === 'Delete') primary = 'Delete'
  else if (code === 'Insert') primary = 'Insert'
  else if (code === 'Home') primary = 'Home'
  else if (code === 'End') primary = 'End'
  else if (code === 'PageUp') primary = 'PageUp'
  else if (code === 'PageDown') primary = 'PageDown'
  else if (code === 'ArrowUp') primary = 'Up'
  else if (code === 'ArrowDown') primary = 'Down'
  else if (code === 'ArrowLeft') primary = 'Left'
  else if (code === 'ArrowRight') primary = 'Right'
  if (!primary) return null

  const candidate = [...mods, primary].join('+')
  try {
    return isDesktopShortcutAccelerator(candidate) ? canonicalShortcutAccelerator(candidate) : null
  } catch {
    return null
  }
}

export function CaptionLockShortcutPane ({ shell, config, onConfigRefresh }: {
  shell: any, config: Dict | null, onConfigRefresh: () => Promise<void>
}): ReactElement {
  const [phase, setPhase] = useState<Phase>('idle')
  const [draft, setDraft] = useState<string[] | null>(null)
  const [keysDown, setKeysDown] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [desktopRecordingSlot, setDesktopRecordingSlot] = useState<DesktopSlot | null>(null)
  const [desktopDraft, setDesktopDraft] = useState<string | null>(null)
  const [desktopSaving, setDesktopSaving] = useState(false)
  const [desktopError, setDesktopError] = useState('')
  const [desktopNotice, setDesktopNotice] = useState('')
  const recorder = useRef<HTMLInputElement>(null)
  const recordButton = useRef<HTMLButtonElement>(null)
  const desktopRecorder = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  const mounted = useRef(true)
  const focusOnIdle = useRef(false)
  const held = useRef(new Set<string>())
  const peak = useRef<string[]>([])
  const invalid = useRef(false)

  const keys: string[] = config?.captionLockShortcut ?? [...DEFAULT_CAPTION_LOCK_SHORTCUT]
  const enabled = config?.captionLockShortcutEnabled !== false
  const busy = phase === 'preparing' || phase === 'saving'
  const closeToTray = config?.closeToTray === true
  const captureEnabled = config?.toggleCaptureShortcutEnabled !== false
  const captureShortcut = config?.toggleCaptureShortcut || DEFAULT_DESKTOP_UX_CONFIG.toggleCaptureShortcut
  const visibilityEnabled = config?.toggleCaptionVisibilityShortcutEnabled !== false
  const visibilityShortcut = config?.toggleCaptionVisibilityShortcut || DEFAULT_DESKTOP_UX_CONFIG.toggleCaptionVisibilityShortcut

  const endRecording = (returnFocus = true, notifyMain = true) => {
    generation.current += 1
    held.current.clear(); peak.current = []; invalid.current = false
    setKeysDown(false); setDraft(null); setError(''); setPhase('idle')
    if (notifyMain) void shell.setCaptionLockShortcutRecording({ recording: false }).catch(() => {})
    focusOnIdle.current = returnFocus
  }

  const cancelDesktopRecording = (notifyMain = true) => {
    setDesktopRecordingSlot(null)
    setDesktopDraft(null)
    setDesktopError('')
    if (notifyMain) void shell.setCaptionLockShortcutRecording?.({ recording: false }).catch(() => {})
  }

  useEffect(() => {
    mounted.current = true
    const blur = () => {
      endRecording(false)
      cancelDesktopRecording(true)
    }
    window.addEventListener('blur', blur)
    const unsubscribeHidden = shell.onHidden?.(() => {
      endRecording(false, false)
      cancelDesktopRecording(false)
    })
    return () => {
      unsubscribeHidden?.()
      mounted.current = false; generation.current += 1
      window.removeEventListener('blur', blur)
      void shell.setCaptionLockShortcutRecording({ recording: false }).catch(() => {})
    }
  }, [shell])

  useEffect(() => {
    if (phase === 'recording') recorder.current?.focus()
    else if (phase === 'idle' && focusOnIdle.current) { focusOnIdle.current = false; recordButton.current?.focus() }
  }, [phase])

  useEffect(() => {
    if (desktopRecordingSlot) desktopRecorder.current?.focus()
  }, [desktopRecordingSlot])

  useEffect(() => {
    if (phase !== 'recording' && phase !== 'preparing') return
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); endRecording() } }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [phase, shell])

  const beginRecording = async () => {
    cancelDesktopRecording(false)
    const requestedAt = ++generation.current
    setPhase('preparing'); setDraft(null); setError(''); setNotice('')
    held.current.clear(); peak.current = []; invalid.current = false; setKeysDown(false)
    try {
      const result = await shell.setCaptionLockShortcutRecording({ recording: true })
      if (!mounted.current || generation.current !== requestedAt) return
      if (!result?.ok) { setError(result?.message || '无法开始录入，请保持设置窗口处于前台。'); setPhase('idle'); return }
      setPhase('recording')
    } catch {
      if (mounted.current && generation.current === requestedAt) { setError('无法开始录入，请重试。'); setPhase('idle') }
    }
  }

  const recordKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.code === 'Tab' && !event.ctrlKey && !event.altKey && !event.shiftKey) return
    event.preventDefault(); event.stopPropagation()
    if (event.code === 'Escape' || event.key === 'Escape') { endRecording(); return }
    if (event.repeat) return
    if (held.current.size === 0) { peak.current = []; invalid.current = false; setError(''); setDraft(null) }
    if (!Object.hasOwn(KEY_VK, event.code) && !MODIFIERS.includes(event.code)) {
      invalid.current = true; setError('这个按键暂不支持。请用 Ctrl、Alt、Shift、字母、数字、功能键或导航键。')
      held.current.add(event.code); setKeysDown(true); return
    }
    const group = modifierGroup(event.code)
    if (group) held.current.delete(group)
    held.current.add(event.code)
    for (const [modifier, isDown] of [['Control', event.ctrlKey], ['Alt', event.altKey], ['Shift', event.shiftKey]] as const) {
      if (isDown && ![...held.current].some(key => modifierGroup(key) === modifier)) held.current.add(modifier)
    }
    held.current = new Set(normalizePressedKeys([...held.current]))
    const captured = canonicalShortcut([...held.current])
    if (captured.length >= peak.current.length || event.code === 'AltRight') peak.current = captured
    setDraft([...peak.current]); setKeysDown(true)
  }

  const recordKeyUp = (event: KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault(); event.stopPropagation()
    held.current.delete(event.code)
    if (!event.ctrlKey) held.current.delete('Control')
    if (!event.altKey) held.current.delete('Alt')
    if (!event.shiftKey) held.current.delete('Shift')
    if (held.current.size !== 0) return
    setKeysDown(false)
    if (!invalid.current && !isCaptionLockShortcut(peak.current)) {
      setError('请使用至多一个普通键与不同修饰键；F12、Alt+Tab、Alt+F4、Ctrl+Alt+Delete 和左 Ctrl+右 Alt 不能录入。')
      invalid.current = true
    }
  }

  const save = async (patch: Dict, recordingSave = false) => {
    const requestedAt = generation.current
    setPhase('saving'); setError(''); setNotice('')
    try {
      const result = await shell.setConfig(patch)
      await onConfigRefresh()
      if (!mounted.current || generation.current !== requestedAt) return
      if (!result?.ok) {
        setError(result?.message || '快捷键设置未保存，请重试。')
        setPhase(recordingSave ? 'recording' : 'idle'); return
      }
      if (recordingSave) endRecording()
      else setPhase('idle')
      setNotice(patch.captionLockShortcutEnabled === false ? '快捷键已关闭，仍可使用工具条锁定按钮。' : '快捷键设置已保存。')
    } catch {
      await onConfigRefresh()
      if (!mounted.current || generation.current !== requestedAt) return
      setError('快捷键设置未保存，请重试。'); setPhase(recordingSave ? 'recording' : 'idle')
    }
  }

  const beginDesktopRecording = async (slot: DesktopSlot) => {
    if (phase !== 'idle') endRecording(false, true)
    setDesktopError('')
    setDesktopNotice('')
    setDesktopDraft(null)
    setDesktopRecordingSlot(slot)
    try {
      await shell.setCaptionLockShortcutRecording?.({ recording: true })
    } catch { /* fallback still records in input */ }
  }

  const handleDesktopKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.code === 'Tab' && !event.ctrlKey && !event.altKey && !event.shiftKey) return
    event.preventDefault(); event.stopPropagation()
    if (event.code === 'Escape' || event.key === 'Escape') {
      cancelDesktopRecording(true)
      return
    }
    if (event.repeat) return
    const accel = keyboardEventToAccelerator(event)
    if (!accel) {
      setDesktopError('请使用 修饰键（Ctrl / Alt / Shift）+ 普通键（如 Ctrl+Alt+S），避开 F12 与系统保留组合键。')
      setDesktopDraft(null)
      return
    }
    const candidateConfig = {
      captionLockShortcutEnabled: enabled,
      captionLockShortcut: keys,
      toggleCaptureShortcutEnabled: desktopRecordingSlot === 'toggleCapture' ? true : captureEnabled,
      toggleCaptureShortcut: desktopRecordingSlot === 'toggleCapture' ? accel : captureShortcut,
      toggleCaptionVisibilityShortcutEnabled: desktopRecordingSlot === 'toggleCaptionVisibility' ? true : visibilityEnabled,
      toggleCaptionVisibilityShortcut: desktopRecordingSlot === 'toggleCaptionVisibility' ? accel : visibilityShortcut
    }
    const conflictCheck = findDesktopShortcutConflicts(candidateConfig)
    if (!conflictCheck.ok) {
      setDesktopError('与现有全局快捷键冲突，请更换组合键。')
      setDesktopDraft(null)
      return
    }
    setDesktopError('')
    setDesktopDraft(accel)
  }

  const saveDesktopConfig = async (patch: Dict, successMsg: string, fromRecorder = false) => {
    setDesktopSaving(true)
    setDesktopError('')
    setDesktopNotice('')
    try {
      const result = await shell.setConfig(patch)
      await onConfigRefresh()
      if (!mounted.current) return
      if (!result?.ok) {
        setDesktopError(result?.message || '设置未保存，请重试。')
        return
      }
      if (fromRecorder) cancelDesktopRecording(true)
      setDesktopNotice(successMsg)
    } catch {
      await onConfigRefresh()
      if (!mounted.current) return
      setDesktopError('设置未保存，请重试。')
    } finally {
      if (mounted.current) setDesktopSaving(false)
    }
  }

  const stateText = !enabled ? '已关闭；仍可点击工具条锁定按钮。' : config?.captionLockShortcutStatus === 'unavailable'
    ? '未能启用。请换一个键位，或使用工具条锁定按钮。'
    : phase === 'recording' ? '正在录入，本功能暂时停用。' : `按 ${shortcutLabel(keys)} 切换字幕窗锁定。`

  const desktopStatuses = config?.desktopShortcutsStatus || {}
  const desktopHint = (slot: DesktopSlot, slotEnabled: boolean, accel: string, actionLabel: string) => {
    if (!slotEnabled) return '已关闭；可通过工具条或系统托盘菜单操作。'
    const st = desktopStatuses[slot]?.status
    if (st === 'conflict' || st === 'unavailable') return '未能启用，可能与其他应用快捷键冲突，请换一个组合键。'
    return `按 ${shortcutDisplayLabel(accel)} ${actionLabel}。`
  }

  return <>
    <h1>快捷键与退出</h1><p className="sub">配置全局快捷键，并选择点击工具条关闭按钮后的退出或托盘行为。</p>
    <div className="group m3-card shortcut-settings">
      <div className="row"><div><div className="label">字幕窗锁定快捷键</div>
        <p className="hint shortcut-hint" id="captionShortcutState" role="status">{stateText}</p></div>
        <label className="switch"><input id="captionShortcutEnabled" type="checkbox" checked={enabled}
          disabled={!config || phase !== 'idle'} aria-describedby="captionShortcutState" aria-label="启用字幕窗锁定快捷键"
          onChange={event => void save({ captionLockShortcutEnabled: event.currentTarget.checked })} /><span>启用</span></label></div>
      <div className="row shortcut-binding"><kbd id="captionShortcutCurrent">{shortcutLabel(keys)}</kbd>
        <div className="shortcut-actions"><button className="secondary-btn" id="captionShortcutRecord" ref={recordButton}
          disabled={!config || phase !== 'idle'} onClick={() => void beginRecording()}>{phase === 'preparing' ? '正在准备…' : '录入按键'}</button>
          <button className="link-btn" id="captionShortcutReset" disabled={!config || phase !== 'idle'}
            onClick={() => void save({ captionLockShortcut: [...DEFAULT_CAPTION_LOCK_SHORTCUT], captionLockShortcutEnabled: true })}>恢复默认</button></div></div>
      {(phase === 'recording' || phase === 'saving' && draft) && <div className="shortcut-recorder">
        <label className="label" htmlFor="captionShortcutInput">按下想使用的按键，然后全部松开</label>
        <input id="captionShortcutInput" ref={recorder} type="text" readOnly disabled={busy}
          value={draft && isCaptionLockShortcut(draft) ? shortcutLabel(draft) : '请按下单键或组合键…'}
          aria-describedby="captionShortcutHelp captionShortcutError" aria-invalid={Boolean(error)}
          onKeyDown={recordKeyDown} onKeyUp={recordKeyUp} />
        <p className="hint shortcut-hint" id="captionShortcutHelp">支持左、右 Ctrl / Alt / Shift；Tab 前往按钮，Esc 取消。点击保存后生效。</p>
        <div className="shortcut-actions"><button className="primary-btn" id="captionShortcutSave"
          disabled={busy || keysDown || invalid.current || !draft || !isCaptionLockShortcut(draft)}
          onClick={() => void save({ captionLockShortcut: draft }, true)}>{phase === 'saving' ? '正在保存…' : '保存'}</button>
          <button className="secondary-btn" id="captionShortcutCancel" disabled={phase === 'saving'} onClick={() => endRecording()}>取消</button></div>
      </div>}
      <p className="shortcut-error" id="captionShortcutError" role="alert" hidden={!error}>{error}</p>
      <p className="hint shortcut-hint" role="status" hidden={!notice}>{notice}</p>
    </div>

    <div className="group shortcut-settings" style={{ marginTop: 14 }}>
      <div className="row">
        <div>
          <div className="label">开始 / 暂停字幕采集快捷键</div>
          <p className="hint shortcut-hint" id="captureShortcutState" role="status">
            {desktopHint('toggleCapture', captureEnabled, captureShortcut, '全局开始或暂停字幕采集')}
          </p>
        </div>
        <label className="switch">
          <input
            id="captureShortcutEnabled"
            type="checkbox"
            checked={captureEnabled}
            disabled={!config || desktopSaving}
            aria-label="启用开始或暂停字幕采集快捷键"
            onChange={(event) => void saveDesktopConfig(
              { toggleCaptureShortcutEnabled: event.currentTarget.checked },
              event.currentTarget.checked ? '采集快捷键已启用。' : '采集快捷键已关闭。'
            )}
          />
          <span>启用</span>
        </label>
      </div>
      <div className="row shortcut-binding">
        <kbd id="captureShortcutCurrent">{shortcutDisplayLabel(captureShortcut) || captureShortcut}</kbd>
        <div className="shortcut-actions">
          <button
            type="button"
            className="secondary-btn"
            id="captureShortcutRecord"
            disabled={!config || desktopSaving}
            onClick={() => void beginDesktopRecording('toggleCapture')}
          >
            更改快捷键
          </button>
          <button
            type="button"
            className="link-btn"
            id="captureShortcutReset"
            disabled={!config || desktopSaving}
            onClick={() => void saveDesktopConfig(
              {
                toggleCaptureShortcut: DEFAULT_DESKTOP_UX_CONFIG.toggleCaptureShortcut,
                toggleCaptureShortcutEnabled: true
              },
              '已恢复默认采集快捷键。'
            )}
          >
            恢复默认
          </button>
        </div>
      </div>

      <div className="row">
        <div>
          <div className="label">显示 / 隐藏字幕条快捷键</div>
          <p className="hint shortcut-hint" id="visibilityShortcutState" role="status">
            {desktopHint('toggleCaptionVisibility', visibilityEnabled, visibilityShortcut, '切换浮动字幕条显示或隐藏')}
          </p>
        </div>
        <label className="switch">
          <input
            id="visibilityShortcutEnabled"
            type="checkbox"
            checked={visibilityEnabled}
            disabled={!config || desktopSaving}
            aria-label="启用显示或隐藏字幕条快捷键"
            onChange={(event) => void saveDesktopConfig(
              { toggleCaptionVisibilityShortcutEnabled: event.currentTarget.checked },
              event.currentTarget.checked ? '字幕条显隐快捷键已启用。' : '字幕条显隐快捷键已关闭。'
            )}
          />
          <span>启用</span>
        </label>
      </div>
      <div className="row shortcut-binding">
        <kbd id="visibilityShortcutCurrent">{shortcutDisplayLabel(visibilityShortcut) || visibilityShortcut}</kbd>
        <div className="shortcut-actions">
          <button
            type="button"
            className="secondary-btn"
            id="visibilityShortcutRecord"
            disabled={!config || desktopSaving}
            onClick={() => void beginDesktopRecording('toggleCaptionVisibility')}
          >
            更改快捷键
          </button>
          <button
            type="button"
            className="link-btn"
            id="visibilityShortcutReset"
            disabled={!config || desktopSaving}
            onClick={() => void saveDesktopConfig(
              {
                toggleCaptionVisibilityShortcut: DEFAULT_DESKTOP_UX_CONFIG.toggleCaptionVisibilityShortcut,
                toggleCaptionVisibilityShortcutEnabled: true
              },
              '已恢复默认显隐快捷键。'
            )}
          >
            恢复默认
          </button>
        </div>
      </div>

      {desktopRecordingSlot && (
        <div className="shortcut-recorder">
          <label className="label" htmlFor="desktopShortcutInput">
            {desktopRecordingSlot === 'toggleCapture' ? '录入「开始 / 暂停字幕采集」组合键' : '录入「显示 / 隐藏字幕条」组合键'}
          </label>
          <input
            id="desktopShortcutInput"
            ref={desktopRecorder}
            type="text"
            readOnly
            disabled={desktopSaving}
            value={desktopDraft ? (shortcutDisplayLabel(desktopDraft) || desktopDraft) : '请按下组合键（如 Ctrl+Alt+S）…'}
            onKeyDown={handleDesktopKeyDown}
          />
          <div className="shortcut-actions">
            <button
              type="button"
              className="primary-btn"
              id="desktopShortcutSave"
              disabled={desktopSaving || !desktopDraft}
              onClick={() => desktopDraft && void saveDesktopConfig(
                desktopRecordingSlot === 'toggleCapture'
                  ? { toggleCaptureShortcut: desktopDraft, toggleCaptureShortcutEnabled: true }
                  : { toggleCaptionVisibilityShortcut: desktopDraft, toggleCaptionVisibilityShortcutEnabled: true },
                '全局快捷键已保存。',
                true
              )}
            >
              {desktopSaving ? '正在保存…' : '保存'}
            </button>
            <button
              type="button"
              className="secondary-btn"
              id="desktopShortcutCancel"
              disabled={desktopSaving}
              onClick={() => cancelDesktopRecording(true)}
            >
              取消
            </button>
          </div>
        </div>
      )}
      <p className="shortcut-error" id="desktopShortcutError" role="alert" hidden={!desktopError}>{desktopError}</p>
      <p className="hint shortcut-hint" id="desktopShortcutNotice" role="status" hidden={!desktopNotice}>{desktopNotice}</p>
    </div>

    <div className="group m3-card shortcut-settings" style={{ marginTop: 14 }}>
      <div className="m3-card-head">
        <div className="label">点击工具条关闭按钮时</div>
        <p className="hint shortcut-hint">明确区分直接退出与应用托盘常驻，避免关闭后进程仍留在后台。</p>
      </div>
      <div className="m3-radio-grid" role="radiogroup" aria-label="点击工具条关闭按钮时的行为">
        <label className={`m3-radio-card${!closeToTray ? ' selected' : ''}`} data-close-mode="exit">
          <input
            id="closeBehaviorExit"
            type="radio"
            name="closeBehavior"
            checked={!closeToTray}
            disabled={!config || desktopSaving}
            aria-label="直接退出应用（推荐默认）"
            onChange={() => void saveDesktopConfig(
              { closeToTray: false },
              '已设为直接退出应用：关闭工具条将立即结束进程。'
            )}
          />
          <span className="m3-radio-dot" aria-hidden="true" />
          <div className="m3-radio-copy">
            <strong>直接退出应用（推荐默认）</strong>
            <span>关闭后立即释放音频采集与本地服务并结束进程，终端会直接返回。</span>
          </div>
        </label>

        <label className={`m3-radio-card${closeToTray ? ' selected' : ''}`} data-close-mode="tray">
          <input
            id="closeBehaviorTray"
            type="radio"
            name="closeBehavior"
            checked={closeToTray}
            disabled={!config || desktopSaving}
            aria-label="最小化到系统托盘常驻"
            onChange={() => void saveDesktopConfig(
              { closeToTray: true },
              '已设为最小化到系统托盘常驻：关闭工具条将隐藏至右下角托盘。'
            )}
          />
          <span className="m3-radio-dot" aria-hidden="true" />
          <div className="m3-radio-copy">
            <strong>最小化到系统托盘常驻</strong>
            <span>关闭工具条仅隐藏悬浮窗，可通过右下角托盘图标或全局快捷键随时恢复。</span>
          </div>
        </label>
      </div>
    </div>

    <p className="note">纯修饰键（如单独右 Alt）仅适用于字幕窗锁定，松开时触发。全局采集/显隐快捷键请使用组合键并避开系统常用键位。</p>
  </>
}
