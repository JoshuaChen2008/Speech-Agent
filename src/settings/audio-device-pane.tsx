import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { AUDIO_ACTIVITY_THRESHOLDS, hasAudioActivity } from '../contracts/audio-devices.js'

type AudioKind = 'loopback' | 'mic'
type AudioSourceMode = AudioKind | 'dual'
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
  selectedKind: AudioSourceMode | null
  selected: {
    loopback: string | null
    mic: string | null
  }
  supportsProcessLoopback: boolean
}

type ProbeState = 'idle' | 'starting' | 'active' | 'error'
type ChannelMeter = { rms: number, peak: number }

function clamp01 (value: unknown): number {
  const num = Number(value)
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0
}

function visualMeterRatio (level: number, kind: AudioKind = 'loopback'): number {
  const floor = AUDIO_ACTIVITY_THRESHOLDS[kind]?.rms ?? 0.00025
  if (level < floor) return 0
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
  selectedKind: AudioSourceMode | null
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
  const [probeKind, setProbeKind] = useState<AudioKind | null>(null)
  const [probeRms, setProbeRms] = useState(0)
  const [probePeak, setProbePeak] = useState(0)
  const [probeError, setProbeError] = useState('')
  const [sessionLevels, setSessionLevels] = useState<Record<AudioKind, ChannelMeter>>(() => {
    const base: Record<AudioKind, ChannelMeter> = {
      loopback: { rms: 0, peak: 0 },
      mic: { rms: 0, peak: 0 }
    }
    if (!activePane || !sessionActive) return base
    const sources = Array.isArray(runtime?.sources) ? runtime.sources : []
    for (const kind of ['loopback', 'mic'] as const) {
      const match = sources.find((item: Dict) => item?.id === kind)
      if (match?.state === 'active') {
        const level = clamp01(match.level)
        base[kind] = { rms: level, peak: level }
      }
    }
    return base
  })

  const probeActiveRef = useRef(false)
  const probeKindRef = useRef<AudioKind | null>(null)
  const probeIdRef = useRef<string | null>(null)
  const probeEpochRef = useRef(0)
  const effectiveKindRef = useRef<AudioSourceMode | null>(selectedKind)
  const activePaneRef = useRef(activePane)
  const sessionActiveRef = useRef(sessionActive)
  const sessionIdRef = useRef<string | null>(runtime?.sessionId ?? null)
  const lastMeterSessionIdRef = useRef<string | null>(runtime?.sessionId ?? null)
  const sessionMeterStepsRef = useRef<Record<AudioKind, number>>({ loopback: -1, mic: -1 })

  const effectiveKind: AudioSourceMode | null = selectedKind ?? catalog?.selectedKind ?? null
  effectiveKindRef.current = effectiveKind
  activePaneRef.current = activePane
  sessionActiveRef.current = sessionActive
  sessionIdRef.current = runtime?.sessionId ?? null

  const stopProbeSafely = useCallback((clearError = false) => {
    probeEpochRef.current += 1
    const wasActive = probeActiveRef.current
    probeActiveRef.current = false
    probeKindRef.current = null
    probeIdRef.current = null
    setProbeKind(null)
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
          if (probeKindRef.current && event.kind && event.kind !== probeKindRef.current) return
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
          probeKindRef.current = null
          probeIdRef.current = null
          setProbeKind(null)
          setProbeState('idle')
          setProbeRms(0)
          setProbePeak(0)
        } else if (event.state === 'error') {
          probeActiveRef.current = false
          probeKindRef.current = null
          probeIdRef.current = null
          setProbeKind(null)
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
        const kind: AudioKind | null = event.sourceId === 'mic'
          ? 'mic'
          : (event.sourceId === 'loopback' ? 'loopback' : null)
        if (!kind) return
        if (effectiveKindRef.current !== 'dual' && effectiveKindRef.current && kind !== effectiveKindRef.current) return
        const nextLevel = clamp01(event.level)
        const nextPeak = clamp01(event.peak ?? nextLevel)
        const nextRmsStep = Math.round(visualMeterRatio(nextLevel, kind) * 100)
        const nextPeakStep = Math.round(visualMeterRatio(nextPeak, kind) * 100)
        const combinedStep = nextRmsStep * 101 + nextPeakStep
        if (combinedStep === sessionMeterStepsRef.current[kind]) return
        sessionMeterStepsRef.current[kind] = combinedStep
        setSessionLevels((current) => ({
          ...current,
          [kind]: { rms: nextLevel, peak: nextPeak }
        }))
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (hasAudioApi) void loadCatalog()

    const beforeUnload = () => {
      if (probeActiveRef.current && typeof shell?.stopAudioProbe === 'function') {
        probeActiveRef.current = false
        probeKindRef.current = null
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

  const runtimeSources = Array.isArray(runtime?.sources) ? runtime.sources : []
  const loopbackSource = runtimeSources.find((item: Dict) => item?.id === 'loopback') ?? null
  const micSource = runtimeSources.find((item: Dict) => item?.id === 'mic') ?? null
  const loopbackSnapshotLevel = sessionActive && loopbackSource?.state === 'active' ? clamp01(loopbackSource.level) : 0
  const micSnapshotLevel = sessionActive && micSource?.state === 'active' ? clamp01(micSource.level) : 0
  const anyListening = sessionActive && (loopbackSource?.state === 'active' || micSource?.state === 'active')

  useEffect(() => {
    const currentSessionId = runtime?.sessionId ?? null
    if (!activePane || !anyListening) {
      lastMeterSessionIdRef.current = currentSessionId
      if (sessionMeterStepsRef.current.loopback !== 0 || sessionMeterStepsRef.current.mic !== 0) {
        sessionMeterStepsRef.current = { loopback: 0, mic: 0 }
        setSessionLevels({
          loopback: { rms: 0, peak: 0 },
          mic: { rms: 0, peak: 0 }
        })
      }
      return
    }
    const sameSession = currentSessionId !== null && currentSessionId === lastMeterSessionIdRef.current
    lastMeterSessionIdRef.current = currentSessionId
    setSessionLevels((current) => {
      const nextLbPeak = sameSession ? Math.max(current.loopback.peak, loopbackSnapshotLevel) : loopbackSnapshotLevel
      const nextMicPeak = sameSession ? Math.max(current.mic.peak, micSnapshotLevel) : micSnapshotLevel
      const lbStep = Math.round(visualMeterRatio(loopbackSnapshotLevel, 'loopback') * 100) * 101 +
        Math.round(visualMeterRatio(nextLbPeak, 'loopback') * 100)
      const micStep = Math.round(visualMeterRatio(micSnapshotLevel, 'mic') * 100) * 101 +
        Math.round(visualMeterRatio(nextMicPeak, 'mic') * 100)
      if (sameSession &&
          lbStep === sessionMeterStepsRef.current.loopback &&
          micStep === sessionMeterStepsRef.current.mic &&
          current.loopback.rms === loopbackSnapshotLevel &&
          current.mic.rms === micSnapshotLevel) {
        return current
      }
      sessionMeterStepsRef.current = { loopback: lbStep, mic: micStep }
      return {
        loopback: { rms: loopbackSnapshotLevel, peak: nextLbPeak },
        mic: { rms: micSnapshotLevel, peak: nextMicPeak }
      }
    })
  }, [activePane, anyListening, runtime?.sessionId, runtime?.revision, loopbackSnapshotLevel, micSnapshotLevel])

  if (!hasAudioApi) return <></>

  const resolveChannelInfo = (kind: AudioKind) => {
    const kindDevices = (catalog?.devices ?? []).filter((item) => item.kind === kind)
    const defaultDevice = kindDevices.find((item) => item.isDefault) ?? null
    const defaultOptionLabel = defaultDevice && defaultDevice.label
      ? `跟随系统默认（${defaultDevice.label}）`
      : '跟随系统默认'
    const savedEndpointId = catalog?.selected?.[kind] ?? null
    const savedDeviceMissing = Boolean(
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
    return { kindDevices, defaultOptionLabel, savedEndpointId, savedDeviceMissing, selectedOptionTitle }
  }

  const handleSelectDevice = async (kind: AudioKind, endpointId: string | null) => {
    if (typeof shell?.selectAudioDevice !== 'function') return
    stopProbeSafely(true)
    setSavingDevice(true)
    setDeviceNotice({ tone: 'neutral', message: '正在保存音频设备…' })
    try {
      const result = await shell.selectAudioDevice({ kind, endpointId })
      if (!result?.ok) {
        setDeviceNotice({ tone: 'danger', message: result?.message || '音频设备未保存，请重试。' })
        await loadCatalog()
        return
      }
      setCatalog((current) => current
        ? {
            ...current,
            selectedKind: effectiveKind === 'dual' ? 'dual' : kind,
            selected: { ...current.selected, [kind]: endpointId }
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
        if (effectiveKind === 'dual') {
          const lbCount = nextCatalog.devices.filter((item) => item.kind === 'loopback').length
          const micCount = nextCatalog.devices.filter((item) => item.kind === 'mic').length
          setDeviceNotice({ tone: 'neutral', message: `已刷新设备列表，检测到 ${lbCount} 个播放设备与 ${micCount} 个麦克风设备。` })
        } else {
          const count = effectiveKind
            ? nextCatalog.devices.filter((item) => item.kind === effectiveKind).length
            : nextCatalog.devices.length
          const kindName = effectiveKind === 'mic' ? '麦克风' : '播放'
          setDeviceNotice({ tone: 'neutral', message: `已刷新设备列表，检测到 ${count} 个活跃${kindName}设备。` })
        }
      } else {
        setDeviceNotice({ tone: 'danger', message: result?.message || '无法读取音频设备，请刷新设备列表。' })
      }
    } catch {
      setDeviceNotice({ tone: 'danger', message: '无法读取音频设备，请刷新设备列表。' })
    } finally {
      setRefreshing(false)
    }
  }

  const handleToggleProbe = async (kind: AudioKind) => {
    const sameChannelRunning = probeKind === kind && (probeState === 'starting' || probeState === 'active')
    if (sameChannelRunning) {
      stopProbeSafely(true)
      return
    }
    if (sessionActive || typeof shell?.startAudioProbe !== 'function') return
    if (probeState === 'starting' || probeState === 'active') {
      stopProbeSafely(true)
    }
    const { savedEndpointId } = resolveChannelInfo(kind)
    const epoch = probeEpochRef.current + 1
    probeEpochRef.current = epoch
    probeActiveRef.current = true
    probeKindRef.current = kind
    probeIdRef.current = null
    setProbeKind(kind)
    setProbeState('starting')
    setProbeError('')
    setProbeRms(0)
    setProbePeak(0)
    try {
      const result = await shell.startAudioProbe({ kind, endpointId: savedEndpointId })
      if (epoch !== probeEpochRef.current) {
        if (result?.ok && typeof shell?.stopAudioProbe === 'function') {
          void Promise.resolve(shell.stopAudioProbe()).catch(() => {})
        }
        return
      }
      if (!result?.ok || !result.value?.probeId) {
        probeActiveRef.current = false
        probeKindRef.current = null
        probeIdRef.current = null
        setProbeKind(null)
        setProbeState('error')
        setProbeError(result?.message || '试音检测未能启动，请检查音频设备。')
        return
      }
      probeIdRef.current = result.value.probeId
      setProbeState('active')
    } catch {
      if (epoch !== probeEpochRef.current) return
      probeActiveRef.current = false
      probeKindRef.current = null
      probeIdRef.current = null
      setProbeKind(null)
      setProbeState('error')
      setProbeError('试音检测未能启动，请检查音频设备。')
    }
  }

  const renderChannelSection = (kind: AudioKind, singleMode: boolean) => {
    const {
      kindDevices,
      defaultOptionLabel,
      savedEndpointId,
      savedDeviceMissing,
      selectedOptionTitle
    } = resolveChannelInfo(kind)

    const channelSource = kind === 'mic' ? micSource : loopbackSource
    const channelListening = sessionActive && channelSource?.state === 'active'
    const channelProbeRunning = probeKind === kind && (probeState === 'starting' || probeState === 'active')
    const channelProbeActive = probeKind === kind && probeState === 'active'
    const liveLevel = channelListening ? sessionLevels[kind].rms : 0
    const livePeak = channelListening ? Math.max(liveLevel, sessionLevels[kind].peak) : 0
    const meterRms = sessionActive ? liveLevel : (channelProbeActive ? probeRms : 0)
    const meterPeak = sessionActive ? livePeak : (channelProbeActive ? probePeak : 0)
    const rmsScale = visualMeterRatio(meterRms, kind)
    const peakScale = visualMeterRatio(meterPeak, kind)
    const meterPercent = Math.round(rmsScale * 100)
    const hasVoiceSignal = sessionActive
      ? (channelListening && hasAudioActivity(kind, liveLevel, livePeak))
      : (channelProbeActive && hasAudioActivity(kind, probeRms, probePeak))

    let meterStatusText = '快速测试所选设备是否有声音（5 秒后自动停止）。'
    if (sessionActive) {
      if (channelListening) {
        meterStatusText = runtime?.audioNotice?.message ||
          (hasVoiceSignal ? '监听中 · 已检测到声音' : '监听中 · 暂未检测到声音')
      } else {
        meterStatusText = '当前会话进行中 · 暂未采集声音'
      }
    } else if (probeKind === kind && probeState === 'starting') {
      meterStatusText = '正在开启试音检测…'
    } else if (channelProbeActive) {
      meterStatusText = hasVoiceSignal
        ? '试音中（5 秒后自动结束）· 已检测到声音'
        : '试音中（5 秒后自动结束）· 暂未检测到声音'
    } else if (probeState === 'error' && (singleMode || probeKind === null)) {
      meterStatusText = '试音检测失败，请检查设备状态。'
    }

    const selectDisabled = sessionActive || sourcePending || savingDevice || loading || !effectiveKind || !catalog
    const probeDisabled = sessionActive || sourcePending || savingDevice || !effectiveKind || savedDeviceMissing || typeof shell?.startAudioProbe !== 'function'
    const deviceLabelTitle = kind === 'mic'
      ? (singleMode ? '麦克风设备' : '麦克风（我）')
      : (singleMode ? '系统音频设备' : '系统音频（对方）')
    const selectId = singleMode ? 'audioDeviceSelect' : (kind === 'mic' ? 'audioMicSelect' : 'audioLoopbackSelect')
    const probeBtnId = singleMode ? 'audioProbeToggle' : (kind === 'mic' ? 'audioMicProbeToggle' : 'audioLoopbackProbeToggle')
    const meterId = singleMode ? 'audioLevelMeter' : (kind === 'mic' ? 'audioMicMeter' : 'audioLoopbackMeter')
    const meterPeakId = singleMode ? 'audioLevelMeterPeak' : (kind === 'mic' ? 'audioMicMeterPeak' : 'audioLoopbackMeterPeak')
    const meterFillId = singleMode ? 'audioLevelMeterFill' : (kind === 'mic' ? 'audioMicMeterFill' : 'audioLoopbackMeterFill')
    const meterStateId = singleMode ? 'audioMeterState' : (kind === 'mic' ? 'audioMicMeterState' : 'audioLoopbackMeterState')
    const missingId = singleMode ? 'audioDeviceMissingAlert' : (kind === 'mic' ? 'audioMicMissingAlert' : 'audioLoopbackMissingAlert')
    const resetId = singleMode ? 'audioDeviceResetDefault' : (kind === 'mic' ? 'audioMicResetDefault' : 'audioLoopbackResetDefault')
    const percentId = singleMode ? 'audioLevelPercent' : (kind === 'mic' ? 'audioMicLevelPercent' : 'audioLoopbackLevelPercent')
    const selectValue = savedEndpointId ?? ''

    return <div className="audio-device-channel" key={kind}>
      <div className="audio-device-block">
        <div className="audio-device-head">
          <div>
            <label className="label" htmlFor={selectId}>{deviceLabelTitle}</label>
            <div className="hint audio-device-hint">
              {kind === 'mic'
                ? '选择具体麦克风，或跟随系统默认。'
                : '选择播放设备，或跟随系统默认。'}
            </div>
          </div>
          {singleMode && (
            <button
              type="button"
              className="secondary-btn"
              id="audioDeviceRefresh"
              disabled={refreshing || savingDevice || typeof shell?.refreshAudioDevices !== 'function'}
              onClick={() => void handleRefreshDevices()}
            >
              {refreshing ? '刷新中…' : '刷新设备'}
            </button>
          )}
        </div>
        <div className="audio-device-control">
          <select
            id={selectId}
            aria-label={deviceLabelTitle}
            title={selectedOptionTitle}
            aria-invalid={savedDeviceMissing ? 'true' : undefined}
            value={selectValue}
            disabled={selectDisabled}
            onChange={(event) => {
              const nextValue = event.currentTarget.value
              void handleSelectDevice(kind, nextValue === '' ? null : nextValue)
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
        <div className="audio-device-alert" id={missingId} role="alert">
          <span>原设备已断开或不可用，请重新选择设备或切回跟随系统默认。</span>
          <button
            type="button"
            className="secondary-btn"
            id={resetId}
            disabled={sessionActive || sourcePending || savingDevice}
            onClick={() => void handleSelectDevice(kind, null)}
          >
            切回跟随系统默认
          </button>
        </div>
      )}

      {!loading && catalog !== null && kindDevices.length === 0 && (
        <p className="audio-device-status" id={singleMode ? 'audioDeviceEmptyHint' : undefined} data-tone="warn" role="status">
          {kind === 'mic'
            ? '未检测到活跃麦克风设备，请检查设备连接或系统权限后点击“刷新设备”。'
            : '未检测到活跃播放设备，请检查系统音频输出后点击“刷新设备”。'}
        </p>
      )}

      <div className="audio-meter-block" id={singleMode ? 'audioLevelMeterBlock' : undefined}>
        <div className="audio-meter-head">
          <div>
            <div className="label">{singleMode ? '实时输入电平' : `${deviceLabelTitle}电平`}</div>
            <div className="hint audio-device-hint" id={meterStateId} aria-live="polite">{meterStatusText}</div>
          </div>
          <button
            type="button"
            className={channelProbeRunning ? 'primary-btn' : 'secondary-btn'}
            id={probeBtnId}
            aria-pressed={channelProbeRunning}
            disabled={!channelProbeRunning && probeDisabled}
            onClick={() => void handleToggleProbe(kind)}
          >
            {channelProbeRunning ? '停止试音' : '试音检测'}
          </button>
        </div>
        <div
          className="audio-meter-track"
          id={meterId}
          role="meter"
          aria-label={`${deviceLabelTitle}实时电平`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={meterPercent}
          data-live={channelListening || channelProbeActive ? 'on' : 'off'}
        >
          <span
            className="audio-meter-peak"
            id={meterPeakId}
            style={{ transform: `scaleX(${peakScale.toFixed(3)})` }}
          />
          <span
            className="audio-meter-fill"
            id={meterFillId}
            style={{ transform: `scaleX(${rmsScale.toFixed(3)})` }}
          />
        </div>
        <div className="audio-meter-meta">
          <span>{sessionActive ? '会话监听中' : (channelProbeRunning ? '试音检测中' : '待检测')}</span>
          <span id={percentId}>{meterPercent}%</span>
        </div>
      </div>
    </div>
  }

  return <div className="group audio-device-pane" id="audioDevicePane">
    {effectiveKind === 'dual' ? (
      <>
        <div className="audio-device-head">
          <div>
            <div className="label">双路会议采集设备</div>
            <div className="hint audio-device-hint">系统音频（对方）与麦克风（我）将同时独立识别与标记说话人。</div>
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
        <p className="audio-dual-echo-note" id="audioDualEchoNote" role="note">
          防回声提示：双路模式下若使用外放扬声器，麦克风可能拾取对方声音导致字幕重复。建议佩戴耳机参加会议。
        </p>
        <div className="audio-device-dual-grid">
          {renderChannelSection('loopback', false)}
          {renderChannelSection('mic', false)}
        </div>
      </>
    ) : (
      renderChannelSection(effectiveKind === 'mic' ? 'mic' : 'loopback', true)
    )}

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
