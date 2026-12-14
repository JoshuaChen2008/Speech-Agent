import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'

type AudioKind = 'loopback' | 'mic'
type Dict = Record<string, any>

interface AudioDeviceItem {
  endpointId: string
  kind: AudioKind
  label: string
  isDefault: boolean
  isCommunicationsDefault: boolean
}

interface AudioDeviceCatalog {
  devices: AudioDeviceItem[]
  selectedKind: AudioKind | null
  selected: {
    loopback: string | null
    mic: string | null
  }
  supportsProcessLoopback: boolean
}

type ProbeState = 'idle' | 'starting' | 'active' | 'error'

function clamp01 (value: unknown): number {
  const num = Number(value)
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0
}

function visualMeterRatio (level: number): number {
  if (level <= 0.001) return 0
  return Math.min(1, Math.pow(level, 0.55))
}

export function AudioDevicePane ({
  shell,
  activePane,
  selectedKind,
  sessionActive,
  runtime,
  sourcePending
}: {
  shell: any
  activePane: boolean
  selectedKind: AudioKind | null
  sessionActive: boolean
  runtime: Dict | null
  sourcePending: boolean
}): ReactElement {
  const hasAudioApi = typeof shell?.getAudioDevices === 'function'
  const [catalog, setCatalog] = useState<AudioDeviceCatalog | null>(null)
  const [loading, setLoading] = useState(hasAudioApi)
  const [refreshing, setRefreshing] = useState(false)
  const [savingDevice, setSavingDevice] = useState(false)
  const [deviceNotice, setDeviceNotice] = useState<{ tone: 'neutral' | 'warn' | 'danger', message: string } | null>(null)
  const [probeState, setProbeState] = useState<ProbeState>('idle')
  const [probeRms, setProbeRms] = useState(0)
  const [probePeak, setProbePeak] = useState(0)
  const [probeError, setProbeError] = useState('')
  const [sessionLevel, setSessionLevel] = useState(() => {
    if (!activePane || !sessionActive) return 0
    const sources = Array.isArray(runtime?.sources) ? runtime.sources : []
    const match = selectedKind
      ? (sources.find((item: Dict) => item.id === selectedKind) ?? sources.find((item: Dict) => item.state === 'active') ?? null)
      : null
    return match?.state === 'active' ? clamp01(match.level) : 0
  })
  const [sessionPeak, setSessionPeak] = useState(0)

  const probeActiveRef = useRef(false)
  const probeIdRef = useRef<string | null>(null)
  const probeEpochRef = useRef(0)
  const effectiveKindRef = useRef<AudioKind | null>(selectedKind)
  const activePaneRef = useRef(activePane)
  const sessionActiveRef = useRef(sessionActive)
  const sessionIdRef = useRef<string | null>(runtime?.sessionId ?? null)
  const sessionMeterStepRef = useRef(-1)

  const effectiveKind: AudioKind | null = selectedKind ?? catalog?.selectedKind ?? null
  effectiveKindRef.current = effectiveKind
  activePaneRef.current = activePane
  sessionActiveRef.current = sessionActive
  sessionIdRef.current = runtime?.sessionId ?? null

  const stopProbeSafely = useCallback((clearError = false) => {
    probeEpochRef.current += 1
    const wasActive = probeActiveRef.current
    probeActiveRef.current = false
    probeIdRef.current = null
    setProbeState((current) => (current === 'error' && !clearError ? 'error' : 'idle'))
    setProbeRms(0)
    setProbePeak(0)
    if (clearError) setProbeError('')
    if (wasActive && typeof shell?.stopAudioProbe === 'function') {
      void Promise.resolve(shell.stopAudioProbe()).catch(() => {})
    }
  }, [shell])

  const loadCatalog = useCallback(async () => {
    if (typeof shell?.getAudioDevices !== 'function') {
      setLoading(false)
      return
    }
    try {
      const result = await shell.getAudioDevices()
      if (result?.ok && result.value) {
        setCatalog(result.value as AudioDeviceCatalog)
        setDeviceNotice((current) => current?.tone === 'danger' ? null : current)
      } else if (result && result.ok === false) {
        setDeviceNotice({ tone: 'danger', message: result.message || '无法读取音频设备，请刷新设备列表。' })
      }
    } catch {
      setDeviceNotice({ tone: 'danger', message: '无法读取音频设备，请刷新设备列表。' })
    } finally {
      setLoading(false)
    }
  }, [shell])

  useEffect(() => {
    let live = true
    const disposers: Array<() => void> = []

    if (typeof shell?.onAudioDevicesChanged === 'function') {
      const off = shell.onAudioDevicesChanged((payload: AudioDeviceCatalog) => {
        if (!live || !payload) return
        setCatalog(payload)
        setLoading(false)
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (typeof shell?.onAudioProbe === 'function') {
      const off = shell.onAudioProbe((event: Dict) => {
        if (!live || !event || typeof event !== 'object') return
        if (!probeActiveRef.current) return
        if (probeIdRef.current !== null && event.probeId !== probeIdRef.current) return
        if (probeIdRef.current === null) {
          if (effectiveKindRef.current && event.kind && event.kind !== effectiveKindRef.current) return
          if (typeof event.probeId === 'string' && event.probeId.length > 0) {
            probeIdRef.current = event.probeId
          }
        }
        if (event.state === 'active') {
          setProbeState('active')
          setProbeRms(clamp01(event.rms))
          setProbePeak(clamp01(event.peak))
          setProbeError('')
        } else if (event.state === 'stopped') {
          probeActiveRef.current = false
          probeIdRef.current = null
          setProbeState('idle')
          setProbeRms(0)
          setProbePeak(0)
        } else if (event.state === 'error') {
          probeActiveRef.current = false
          probeIdRef.current = null
          setProbeState('error')
          setProbeRms(0)
          setProbePeak(0)
          setProbeError(event.error?.message || '试音检测失败，请检查音频设备。')
        }
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (typeof shell?.onAudioLevel === 'function') {
      const off = shell.onAudioLevel((event: Dict) => {
        if (!live || !event || typeof event !== 'object') return
        if (!activePaneRef.current || !sessionActiveRef.current) return
        if (sessionIdRef.current == null || event.sessionId !== sessionIdRef.current) return
        if (effectiveKindRef.current && event.sourceId && event.sourceId !== effectiveKindRef.current) return
        const nextLevel = clamp01(event.level)
        const nextPeak = clamp01(event.peak ?? nextLevel)
        const nextRmsStep = Math.round(visualMeterRatio(nextLevel) * 100)
        const nextPeakStep = Math.round(visualMeterRatio(nextPeak) * 100)
        const combinedStep = nextRmsStep * 101 + nextPeakStep
        if (combinedStep === sessionMeterStepRef.current) return
        sessionMeterStepRef.current = combinedStep
        setSessionLevel(nextLevel)
        setSessionPeak(nextPeak)
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (hasAudioApi) void loadCatalog()

    const beforeUnload = () => {
      if (probeActiveRef.current && typeof shell?.stopAudioProbe === 'function') {
        probeActiveRef.current = false
        probeIdRef.current = null
        void Promise.resolve(shell.stopAudioProbe()).catch(() => {})
      }
    }
    window.addEventListener('beforeunload', beforeUnload)

    return () => {
      live = false
      window.removeEventListener('beforeunload', beforeUnload)
      stopProbeSafely(false)
      disposers.forEach((dispose) => dispose())
    }
  }, [hasAudioApi, loadCatalog, shell, stopProbeSafely])

  useEffect(() => {
    if (!activePane) {
      stopProbeSafely(false)
    } else if (hasAudioApi && catalog === null && !loading) {
      void loadCatalog()
    }
  }, [activePane, catalog, hasAudioApi, loadCatalog, loading, stopProbeSafely])

  useEffect(() => {
    if (sessionActive) stopProbeSafely(true)
  }, [sessionActive, stopProbeSafely])

  useEffect(() => {
    stopProbeSafely(true)
  }, [selectedKind, stopProbeSafely])

  if (!hasAudioApi) return <></>

  const kindDevices = effectiveKind
    ? (catalog?.devices ?? []).filter((item) => item.kind === effectiveKind)
    : []
  const defaultDevice = kindDevices.find((item) => item.isDefault) ?? null
  const defaultOptionLabel = defaultDevice && defaultDevice.label
    ? `跟随系统默认（${defaultDevice.label}）`
    : '跟随系统默认'
  const savedEndpointId = effectiveKind ? (catalog?.selected?.[effectiveKind] ?? null) : null
  const savedDeviceMissing = Boolean(
    effectiveKind &&
    savedEndpointId !== null &&
    catalog !== null &&
    !kindDevices.some((item) => item.endpointId === savedEndpointId)
  )
  const selectedDevice = savedEndpointId !== null
    ? kindDevices.find((item) => item.endpointId === savedEndpointId) ?? null
    : null
  const selectedOptionTitle = savedDeviceMissing
    ? '已保存设备当前不可用（请重新选择）'
    : selectedDevice
      ? (selectedDevice.isDefault ? `${selectedDevice.label}（系统默认）` : selectedDevice.label)
      : defaultOptionLabel

  const handleSelectDevice = async (endpointId: string | null) => {
    if (!effectiveKind || typeof shell?.selectAudioDevice !== 'function') return
    stopProbeSafely(true)
    setSavingDevice(true)
    setDeviceNotice({ tone: 'neutral', message: '正在保存音频设备…' })
    try {
      const result = await shell.selectAudioDevice({ kind: effectiveKind, endpointId })
      if (!result?.ok) {
        setDeviceNotice({ tone: 'danger', message: result?.message || '音频设备未保存，请重试。' })
        await loadCatalog()
        return
      }
      setCatalog((current) => current
        ? {
            ...current,
            selectedKind: effectiveKind,
            selected: { ...current.selected, [effectiveKind]: endpointId }
          }
        : current)
      setDeviceNotice({ tone: 'neutral', message: '音频设备已更新，将在下次开始会话时生效。' })
    } catch {
      setDeviceNotice({ tone: 'danger', message: '音频设备未保存，请重试。' })
      await loadCatalog()
    } finally {
      setSavingDevice(false)
    }
  }

  const handleRefreshDevices = async () => {
    if (typeof shell?.refreshAudioDevices !== 'function') return
    setRefreshing(true)
    try {
      const result = await shell.refreshAudioDevices()
      if (result?.ok && result.value) {
        const nextCatalog = result.value as AudioDeviceCatalog
        setCatalog(nextCatalog)
        const count = effectiveKind
          ? nextCatalog.devices.filter((item) => item.kind === effectiveKind).length
          : nextCatalog.devices.length
        const kindName = effectiveKind === 'mic' ? '麦克风' : '播放'
        setDeviceNotice({ tone: 'neutral', message: `已刷新设备列表，检测到 ${count} 个活跃${kindName}设备。` })
      } else {
        setDeviceNotice({ tone: 'danger', message: result?.message || '无法读取音频设备，请刷新设备列表。' })
      }
    } catch {
      setDeviceNotice({ tone: 'danger', message: '无法读取音频设备，请刷新设备列表。' })
    } finally {
      setRefreshing(false)
    }
  }

  const handleToggleProbe = async () => {
    if (probeState === 'starting' || probeState === 'active') {
      stopProbeSafely(true)
      return
    }
    if (!effectiveKind || sessionActive || typeof shell?.startAudioProbe !== 'function') return
    const epoch = probeEpochRef.current + 1
    probeEpochRef.current = epoch
    probeActiveRef.current = true
    probeIdRef.current = null
    setProbeState('starting')
    setProbeError('')
    setProbeRms(0)
    setProbePeak(0)
    try {
      const result = await shell.startAudioProbe({ kind: effectiveKind, endpointId: savedEndpointId })
      if (epoch !== probeEpochRef.current) {
        if (result?.ok && typeof shell?.stopAudioProbe === 'function') {
          void Promise.resolve(shell.stopAudioProbe()).catch(() => {})
        }
        return
      }
      if (!result?.ok || !result.value?.probeId) {
        probeActiveRef.current = false
        probeIdRef.current = null
        setProbeState('error')
        setProbeError(result?.message || '试音检测未能启动，请检查音频设备。')
        return
      }
      probeIdRef.current = result.value.probeId
      setProbeState('active')
    } catch {
      if (epoch !== probeEpochRef.current) return
      probeActiveRef.current = false
      probeIdRef.current = null
      setProbeState('error')
      setProbeError('试音检测未能启动，请检查音频设备。')
    }
  }

  const runtimeSources = Array.isArray(runtime?.sources) ? runtime.sources : []
  const activeRuntimeSource = effectiveKind
    ? (runtimeSources.find((item: Dict) => item.id === effectiveKind) ?? runtimeSources.find((item: Dict) => item.state === 'active') ?? null)
    : null
  const sessionListening = sessionActive && activeRuntimeSource?.state === 'active'
  const snapshotLevel = sessionListening ? clamp01(activeRuntimeSource?.level) : 0

  useEffect(() => {
    if (!activePane || !sessionListening) {
      if (sessionMeterStepRef.current !== 0) {
        sessionMeterStepRef.current = 0
        setSessionLevel(0)
        setSessionPeak(0)
      }
      return
    }
    const nextStep = Math.round(visualMeterRatio(snapshotLevel) * 100) * 102
    if (nextStep !== sessionMeterStepRef.current) {
      sessionMeterStepRef.current = nextStep
      setSessionLevel(snapshotLevel)
      setSessionPeak(snapshotLevel)
    }
  }, [activePane, sessionListening, runtime?.revision, snapshotLevel])

  const liveLevel = sessionListening ? sessionLevel : 0
  const livePeak = sessionListening ? Math.max(liveLevel, sessionPeak) : 0
  const probeRunning = probeState === 'starting' || probeState === 'active'
  const meterRms = sessionActive ? liveLevel : (probeState === 'active' ? probeRms : 0)
  const meterPeak = sessionActive ? livePeak : (probeState === 'active' ? probePeak : 0)
  const rmsScale = visualMeterRatio(meterRms)
  const peakScale = visualMeterRatio(meterPeak)
  const meterPercent = Math.round(rmsScale * 100)
  const hasVoiceSignal = sessionActive
    ? liveLevel >= 0.002
    : (probeState === 'active' && (probePeak >= 0.005 || probeRms >= 0.002))

  let meterStatusText = '快速测试所选设备是否有声音（5 秒后自动停止）。'
  if (sessionActive) {
    if (sessionListening) {
      meterStatusText = runtime?.audioNotice?.message ||
        (hasVoiceSignal ? '监听中 · 已检测到声音' : '监听中 · 暂未检测到声音')
    } else {
      meterStatusText = '当前会话进行中 · 暂未采集声音'
    }
  } else if (probeState === 'starting') {
    meterStatusText = '正在开启试音检测…'
  } else if (probeState === 'active') {
    meterStatusText = hasVoiceSignal
      ? '试音中（5 秒后自动结束）· 已检测到声音'
      : '试音中（5 秒后自动结束）· 暂未检测到声音'
  } else if (probeState === 'error') {
    meterStatusText = '试音检测失败，请检查设备状态。'
  }

  const selectDisabled = sessionActive || sourcePending || savingDevice || loading || !effectiveKind || !catalog
  const probeDisabled = sessionActive || sourcePending || savingDevice || !effectiveKind || savedDeviceMissing || typeof shell?.startAudioProbe !== 'function'
  const deviceLabelTitle = effectiveKind === 'mic' ? '麦克风设备' : '系统音频设备'
  const selectValue = savedEndpointId ?? ''

  return <div className="group audio-device-pane" id="audioDevicePane">
    <div className="audio-device-block">
      <div className="audio-device-head">
        <div>
          <label className="label" htmlFor="audioDeviceSelect">{deviceLabelTitle}</label>
          <div className="hint audio-device-hint">
            {effectiveKind === 'mic'
              ? '选择具体麦克风，或跟随系统默认。'
              : '选择播放设备，或跟随系统默认。'}
          </div>
        </div>
        <button
          type="button"
          className="secondary-btn"
          id="audioDeviceRefresh"
          disabled={refreshing || savingDevice || typeof shell?.refreshAudioDevices !== 'function'}
          onClick={() => void handleRefreshDevices()}
        >
          {refreshing ? '刷新中…' : '刷新设备'}
        </button>
      </div>
      <div className="audio-device-control">
        <select
          id="audioDeviceSelect"
          aria-label={deviceLabelTitle}
          title={selectedOptionTitle}
          aria-invalid={savedDeviceMissing ? 'true' : undefined}
          value={selectValue}
          disabled={selectDisabled}
          onChange={(event) => {
            const nextValue = event.currentTarget.value
            void handleSelectDevice(nextValue === '' ? null : nextValue)
          }}
        >
          {savedDeviceMissing && savedEndpointId !== null && (
            <option value={savedEndpointId} disabled>已保存设备当前不可用（请重新选择）</option>
          )}
          <option value="">{defaultOptionLabel}</option>
          {kindDevices.map((device) => (
            <option key={device.endpointId} value={device.endpointId}>
              {device.isDefault ? `${device.label}（系统默认）` : device.label}
            </option>
          ))}
        </select>
      </div>
    </div>

    {savedDeviceMissing && (
      <div className="audio-device-alert" id="audioDeviceMissingAlert" role="alert">
        <span>原设备已断开或不可用，请重新选择设备或切回跟随系统默认。</span>
        <button
          type="button"
          className="secondary-btn"
          id="audioDeviceResetDefault"
          disabled={sessionActive || sourcePending || savingDevice}
          onClick={() => void handleSelectDevice(null)}
        >
          切回跟随系统默认
        </button>
      </div>
    )}

    {!loading && catalog !== null && effectiveKind !== null && kindDevices.length === 0 && (
      <p className="audio-device-status" id="audioDeviceEmptyHint" data-tone="warn" role="status">
        {effectiveKind === 'mic'
          ? '未检测到活跃麦克风设备，请检查设备连接或系统权限后点击“刷新设备”。'
          : '未检测到活跃播放设备，请检查系统音频输出后点击“刷新设备”。'}
      </p>
    )}

    <div className="audio-meter-block" id="audioLevelMeterBlock">
      <div className="audio-meter-head">
        <div>
          <div className="label">实时输入电平</div>
          <div className="hint audio-device-hint" id="audioMeterState" aria-live="polite">{meterStatusText}</div>
        </div>
        <button
          type="button"
          className={probeRunning ? 'primary-btn' : 'secondary-btn'}
          id="audioProbeToggle"
          aria-pressed={probeRunning}
          disabled={!probeRunning && probeDisabled}
          onClick={() => void handleToggleProbe()}
        >
          {probeRunning ? '停止试音' : '试音检测'}
        </button>
      </div>
      <div
        className="audio-meter-track"
        id="audioLevelMeter"
        role="meter"
        aria-label="实时音频输入电平"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={meterPercent}
        data-live={sessionListening || probeState === 'active' ? 'on' : 'off'}
      >
        <span
          className="audio-meter-peak"
          id="audioLevelMeterPeak"
          style={{ transform: `scaleX(${peakScale.toFixed(3)})` }}
        />
        <span
          className="audio-meter-fill"
          id="audioLevelMeterFill"
          style={{ transform: `scaleX(${rmsScale.toFixed(3)})` }}
        />
      </div>
      <div className="audio-meter-meta">
        <span>{sessionActive ? '会话监听中' : (probeRunning ? '试音检测中' : '待检测')}</span>
        <span id="audioLevelPercent">{meterPercent}%</span>
      </div>
    </div>

    {sessionActive && (
      <p className="audio-device-status" id="audioSessionLockNote" data-tone="warn" role="status">
        请先停止当前会话后再切换音频来源或设备。
      </p>
    )}
    {probeError && (
      <p className="audio-device-status" id="audioProbeError" data-tone="danger" role="alert">
        {probeError}
      </p>
    )}
    {deviceNotice && (
      <p className="audio-device-status" id="audioDeviceStatus" data-tone={deviceNotice.tone} role={deviceNotice.tone === 'danger' ? 'alert' : 'status'} aria-live="polite">
        {deviceNotice.message}
      </p>
    )}
  </div>
}
