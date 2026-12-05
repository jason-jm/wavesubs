import { modelOptionLabel } from '../lib/models'
import { useCallback, useEffect, useState } from 'react'
import type {
  BatchEntry,
  BatchSourceMode,
  BatchOverride,
  ExportContent,
  ExportFormat,
  JobRequest,
  ModelDownloadProgress,
  ModelKind,
  ModelsOverview,
  SettingsUpdate,
  SettingsView
} from '../../../shared/types'
import { useI18n } from '../i18n'
import type { Translate } from '../../../shared/i18n'
import { SOURCE_LANGUAGES, TARGET_LANGUAGES, targetLanguageLabel } from '../lib/languages'
import { cacheNote } from '../lib/jobSummary'
import { QC_TAG, qcFindingText } from '../lib/qc'
import { batchSource, type BatchSource } from '../lib/batchSources'
import { planBatchEntry, type BatchResources } from '../lib/runBatchQueue'
import { fileNameOf } from '../lib/paths'
import { audioTrackLabel, subtitleTrackLabel } from '../lib/trackLabels'
import { Icon } from '../components/Icon'
import { ModelDownloadNotice } from '../components/ModelDownloadNotice'
import type { ModelError } from '../App'
import { formatDuration } from '../lib/duration'
import { useStageEta } from '../lib/useStageEta'

interface Props {
  settings: SettingsView | null
  overview: ModelsOverview | null
  entries: BatchEntry[]
  running: boolean
  stopping: boolean
  onAdd: (paths: string[]) => number
  onRemove: (id: string) => void
  onClear: () => void
  /** 传 undefined 表示这一项恢复成完全跟随全局 */
  onOverride: (id: string, override: BatchOverride | undefined) => void
  onEdit: (path: string) => void
  sourceMode: BatchSourceMode
  onSourceMode: (mode: BatchSourceMode) => void
  onStart: (request: JobRequest, mode: BatchSourceMode, resources: BatchResources) => void
  onStop: () => void
  /** 立刻取消正在跑的那个文件（退回等待），队列继续处理后面的 */
  onCancelCurrent: () => void
  signsSupported: boolean
  /** process.platform：Windows 上画面文字的说明要提语言包 */
  platform: string
  updateSettings: (patch: SettingsUpdate) => Promise<void>
  goModels: (kind?: 'asr' | 'llm' | 'cloud') => void
  onSelectModel: (file: string) => void
  onSelectLlm: (file: string) => void
  downloads: Record<string, ModelDownloadProgress>
  modelError: ModelError | null
  onDownload: (kind: ModelKind, file: string) => void
  onCancelDownload: (kind: ModelKind, file: string) => void
}

function Select(props: {
  value: string
  onChange: (v: string) => void
  disabled?: boolean
  wide?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <span className={props.wide ? 'select select-wide' : 'select'}>
      <select
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
      >
        {props.children}
      </select>
    </span>
  )
}

/** 「跟随全局」在下拉框里的取值。用空串而不是特殊字符串，省得和真实取值撞上 */
const FOLLOW = ''

function effectiveSource(entry: BatchEntry, mode: BatchSourceMode, language: string): BatchSource | undefined {
  return entry.info && batchSource(entry.info, mode, entry.override?.source, entry.attachedSubtitles, entry.override?.language ?? language)
}

function sourceSummary(entry: BatchEntry, mode: BatchSourceMode, language: string, t: Translate): string | null {
  if (entry.probing) return t('batch.probing')
  if (!entry.info) return entry.probeError ? t('batch.probeFailed') : null
  const src = effectiveSource(entry, mode, language)
  if (!src) return null
  if (typeof src === 'string') return t(src)
  if (src.kind === 'file') return t('file.subtitleFormat', { format: entry.info.format.toUpperCase() })
  if (src.kind === 'sidecar') return t('batch.sidecar') + ' · ' + fileNameOf(src.path)
  if (src.kind === 'asr') return t('home.source.asr')
  if (src.kind === 'embedded') {
    const track = entry.info.subtitleStreams.find((x) => x.subtitleIndex === src.subtitleIndex)
    return track ? subtitleTrackLabel(track, t) : null
  }
  return null
}

/**
 * 单个文件的个别设置面板。
 *
 * 每一项默认都是「跟随全局」，只有用户明确挑了别的才写进 override。
 * 所以之后改全局设置，没被单独指定的字段仍然会跟着变——这正是
 * 「大部分文件一个配置、个别文件另说」想要的行为。
 */
function EntryConfig(props: {
  entry: BatchEntry
  mode: BatchSourceMode
  language: string
  providers: SettingsView['translation']['providers']
  onChange: (o: BatchOverride | undefined) => void
  t: Translate
}): React.JSX.Element {
  const { locale } = useI18n()
  const { entry, providers, onChange, t } = props
  const o = entry.override ?? {}
  const info = entry.info

  const set = (patch: BatchOverride, drop: Array<keyof BatchOverride> = []): void => {
    const next: BatchOverride = { ...o, ...patch }
    for (const k of drop) delete next[k]
    onChange(Object.keys(next).length > 0 ? next : undefined)
  }

  const src = effectiveSource(entry, props.mode, props.language)
  const usingAsr = typeof src !== 'string' && src?.kind === 'asr'
  const sidecars = new Set([...(info?.sidecars ?? []), ...(entry.attachedSubtitles ?? [])].map(file => file.path))
  if (o.source?.kind === 'sidecar') sidecars.add(o.source.path)
  const [pickError, setPickError] = useState('')
  const sourceValue = !o.source || (props.mode === 'subtitles' && o.source.kind === 'asr')
    ? FOLLOW
    : o.source.kind === 'embedded'
      ? `sub:${o.source.subtitleIndex}`
      : o.source.kind === 'sidecar' ? 'external:' + o.source.path
      : o.source.kind === 'asr'
        ? 'asr'
        : FOLLOW

  // 不翻译时目标语言和服务都无从谈起，用 'none' 表示，和全局那边的写法保持一致
  const targetValue = o.translate === false ? 'none' : (o.targetLanguage ?? FOLLOW)
  const serviceValue = !o.engine ? FOLLOW : o.engine === 'local' ? 'local' : `api:${o.providerId ?? ''}`

  const followOption = <option value={FOLLOW}>{t('batch.perFile.follow')}</option>

  return (
    <div className="row-editing">
      {info?.kind === 'video' && (
        <div className="row">
          <div className="row-label">
            <strong>{t('home.source')}</strong>
            <span>{t('home.source.hint')}</span>
          </div>
          <div className="row-control">
            <Select
              value={sourceValue}
              wide
              onChange={async v => {
                setPickError('')
                if (v === FOLLOW) set({}, ['source', 'audioIndex'])
                else if (v === 'asr') set({ source: { kind: 'asr' } })
                else if (v === 'browse') {
                  try {
                    const path = await window.waveSubs.pickSubtitle()
                    if (path) set({ source: { kind: 'sidecar', path } }, ['audioIndex'])
                  } catch (err) { setPickError(err instanceof Error ? err.message : String(err)) }
                } else if (v.startsWith('external:')) {
                  set({ source: { kind: 'sidecar', path: v.slice(9) } }, ['audioIndex'])
                } else set({ source: { kind: 'embedded', subtitleIndex: Number(v.slice(4)) } }, ['audioIndex'])
              }}
            >
              {followOption}
              <option value="asr" disabled={props.mode === 'subtitles'}>{t('home.source.asr')}</option>
              {info.subtitleStreams.map((x) => (
                <option key={x.subtitleIndex} value={`sub:${x.subtitleIndex}`} disabled={!x.textBased}>
                  {subtitleTrackLabel(x, t)}
                </option>
              ))}
              {Array.from(sidecars).map(path => <option key={path} value={'external:' + path}>{t('batch.sidecar')} · {path}</option>)}
              <option value="browse">{t('batch.chooseSidecar')}</option>
            </Select>
          </div>
        </div>
      )}

      {pickError && <p className="model-detail queue-error" role="alert">{pickError}</p>}

      {usingAsr && info && info.audioStreams.length > 1 && (
        <div className="row">
          <div className="row-label">
            <strong>{t('home.audioTrack')}</strong>
          </div>
          <div className="row-control">
            <Select
              value={o.audioIndex === undefined ? FOLLOW : String(o.audioIndex)}
              wide
              onChange={(v) => (v === FOLLOW ? set({}, ['audioIndex']) : set({ audioIndex: Number(v) }))}
            >
              {followOption}
              {info.audioStreams.map((x) => (
                <option key={x.audioIndex} value={x.audioIndex}>
                  {audioTrackLabel(x, t)}
                </option>
              ))}
            </Select>
          </div>
        </div>
      )}

      <div className="row">
        <div className="row-label">
          <strong>{t('home.language')}</strong>
          <span>{usingAsr ? t('home.language.hintAsr') : t('home.language.hintSub')}</span>
        </div>
        <div className="row-control lang-flow">
          <Select
            value={o.language ?? FOLLOW}
            onChange={(v) => (v === FOLLOW ? set({}, ['language']) : set({ language: v }))}
          >
            {followOption}
            {SOURCE_LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {t(l.key)}
              </option>
            ))}
          </Select>
          <span className="lang-arrow">→</span>
          <Select
            value={targetValue}
            onChange={(v) => {
              if (v === FOLLOW) set({}, ['translate', 'targetLanguage', 'content'])
              else if (v === 'none') set({ translate: false }, ['targetLanguage'])
              else set({ translate: true, targetLanguage: v })
            }}
          >
            {followOption}
            {TARGET_LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {targetLanguageLabel(l.value, locale, t)}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {o.translate !== false && (
        <div className="row">
          <div className="row-label">
            <strong>{t('home.service')}</strong>
            <span>{t('home.service.hint')}</span>
          </div>
          <div className="row-control">
            <Select
              value={serviceValue}
              wide
              onChange={(v) => {
                if (v === FOLLOW) set({}, ['engine', 'providerId'])
                else if (v === 'local') set({ engine: 'local' }, ['providerId'])
                else set({ engine: 'api', providerId: v.slice(4) })
              }}
            >
              {followOption}
              <optgroup label={t('home.service.localGroup')}>
                <option value="local">{t('home.service.localModel')}</option>
              </optgroup>
              {providers.length > 0 && (
                <optgroup label={t('home.service.cloudGroup')}>
                  {providers.map((x) => (
                    <option key={x.id} value={`api:${x.id}`}>
                      {x.name}
                      {x.hasApiKey ? '' : t('home.service.missingKey')}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </div>
        </div>
      )}

      {o.translate !== false && (
        <div className="row">
          <div className="row-label">
            <strong>{t('home.content')}</strong>
          </div>
          <div className="row-control">
            <Select
              value={o.content ?? FOLLOW}
              onChange={(v) =>
                v === FOLLOW ? set({}, ['content']) : set({ content: v as ExportContent })
              }
            >
              {followOption}
              <option value="translated">{t('home.content.translated')}</option>
              <option value="bilingual">{t('home.content.bilingual')}</option>
            </Select>
          </div>
        </div>
      )}

      <div className="row">
        <div className="row-label">
          <strong>{t('home.format')}</strong>
        </div>
        <div className="row-control">
          <Select
            value={o.format ?? FOLLOW}
            onChange={(v) => (v === FOLLOW ? set({}, ['format']) : set({ format: v as ExportFormat }))}
          >
            {followOption}
            <option value="srt">SRT</option>
            <option value="ass">ASS</option>
          </Select>
        </div>
      </div>

      {entry.override && (
        <div className="row">
          <span className="spacer" />
          <button className="btn btn-quiet link-btn" onClick={() => onChange(undefined)}>
            {t('batch.perFile.reset')}
          </button>
        </div>
      )}
    </div>
  )
}

export function BatchView(props: Props): React.JSX.Element {
  const { settings, overview, entries, running, stopping, onAdd, onRemove, onClear, sourceMode, onSourceMode } = props
  const { onOverride, onEdit, onStart, onStop, onCancelCurrent, signsSupported, platform, updateSettings, goModels, onSelectModel, onSelectLlm, downloads, modelError, onDownload, onCancelDownload } = props
  const { t, locale } = useI18n()

  const [dragOver, setDragOver] = useState(false)
  const [skipped, setSkipped] = useState(0)
  /** 同时只展开一项：一次调一个文件，展开一片反而找不到自己在改哪个 */
  const [openId, setOpenId] = useState<string | null>(null)
  const [sourceLang, setSourceLang] = useState('auto')
  const [targetLang, setTargetLang] = useState('zh')
  /** 'local' 或 'api:<服务 id>'，和单文件页保持一致 */
  const [service, setService] = useState('local')
  const [content, setContent] = useState<ExportContent>('translated')
  const [format, setFormat] = useState<ExportFormat>('srt')
  const [signs, setSigns] = useState(false)
  const runningEntry = entries.find((e) => e.status === 'running')
  const eta = useStageEta(runningEntry?.progress ?? null)

  // 首次拿到设置时，用上次用过的偏好填一遍
  useEffect(() => {
    if (!settings) return
    setTargetLang(settings.translation.targetLanguage)
    setSigns(Boolean(settings.signsEnabled))
    const active = settings.translation.activeProviderId
    setService(!settings.translateEnabled ? 'none' : settings.translation.engine === 'api' && active ? `api:${active}` : 'local')
    setContent(settings.export.content === 'original' ? 'translated' : settings.export.content)
    setFormat(settings.export.format)
  }, [settings])

  const translating = service !== 'none'
  const providers = settings?.translation.providers ?? []
  const useLocal = service === 'local'
  const providerId = service.startsWith('api:') ? service.slice(4) : undefined
  const activeProvider = providers.find((p) => p.id === providerId)
  const selectedAsr = overview?.models.find(m => m.file === overview.selected)
  const selectedLlm = overview?.llmModels.find(m => m.file === overview.llmSelected)
  const unavailableAsr = overview?.selected && !selectedAsr?.installed ? selectedAsr?.name ?? overview.selected : undefined
  const unavailableLlm = overview?.llmSelected && !selectedLlm?.installed ? selectedLlm?.name ?? overview.llmSelected : undefined
  const installedLlm = overview?.llmModels.filter((m) => m.installed) ?? []

  const needApiKey =
    translating && !useLocal && !activeProvider?.hasApiKey
  const needLlmModel = translating && useLocal && overview !== null && (installedLlm.length === 0 || Boolean(unavailableLlm))
  const installedAsr = overview?.models.filter(m => m.installed) ?? []
  const resources: BatchResources = {
    asr: installedAsr.length > 0 && !unavailableAsr,
    llm: installedLlm.length > 0 && !unavailableLlm,
    providers, activeProviderId: settings?.translation.activeProviderId ?? undefined
  }
  const request: JobRequest = {
    language: sourceLang, translate: translating, targetLanguage: targetLang,
    engine: translating ? (useLocal ? 'local' : 'api') : settings?.translation.engine,
    providerId, format, content, signs: translating && signs
  }
  const waitingEntries = entries.filter(e => e.status === 'waiting')
  const plans = new Map(waitingEntries.flatMap(e => e.info
    ? [[e.id, planBatchEntry(request, e, e.info, sourceMode, resources)] as const] : []))
  const usesAsr = sourceMode === 'asr' || waitingEntries.some(e => {
    const src = effectiveSource(e, sourceMode, sourceLang)
    return typeof src !== 'string' && src?.kind === 'asr'
  })
  const needAsrModel = usesAsr && overview !== null && !resources.asr
  const canStart = waitingEntries.some(e => plans.get(e.id)?.request || (!e.probing && !e.info))

  const add = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) return
      setSkipped(onAdd(paths))
    },
    [onAdd]
  )

  const pick = useCallback(async () => {
    add(await window.waveSubs.pickVideos())
  }, [add])

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault()
      setDragOver(false)
      add(Array.from(event.dataTransfer.files).map((f) => window.waveSubs.pathForFile(f)))
    },
    [add]
  )

  function start(): void {
    void updateSettings({
      translateEnabled: translating,
      signsEnabled: signs,
      ...(translating
        ? {
            translation: {
              targetLanguage: targetLang,
              engine: useLocal ? ('local' as const) : ('api' as const),
              ...(providerId ? { activeProviderId: providerId } : {})
            }
          }
        : {}),
      export: { format, ...(translating ? { content } : {}) }
    })
    onStart(request, sourceMode, resources)
  }

  const done = entries.filter((e) => e.status === 'done').length
  const failed = entries.filter((e) => e.status === 'failed').length

  return (
    <div
      className="rise batch-page"
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      /* dragleave 会从每个子元素冒泡上来，光标在卡片之间移动就会灭一下。
         只有真正离开整个页面才熄灭高亮 */
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
      }}
      onDrop={onDrop}
    >
      <div className="section">
        <div className="section-title">{t('batch.settings')}</div>
        <div className="card">
          <div className="row">
            <div className="row-label"><strong>{t('home.source')}</strong><span>{t('batch.sourceHelp')}</span></div>
            <div className="row-control">
              <Select wide value={sourceMode} disabled={running} onChange={v => onSourceMode(v as BatchSourceMode)}>
                <option value="auto">{t('batch.mode.auto')}</option>
                <option value="subtitles">{t('batch.mode.subtitles')}</option>
                <option value="asr">{t('home.source.asr')}</option>
              </Select>
            </div>
          </div>
          {needAsrModel ? (
            <div className="card-notice">
              <ModelDownloadNotice
                unavailable={unavailableAsr}
                needsVerification={selectedAsr?.local?.status === 'verify'}
                folderOffline={overview?.folderOnline === false}
                kind="asr"
                models={overview?.models ?? []}
                downloads={downloads}
                error={modelError}
                onDownload={onDownload}
                onCancel={onCancelDownload}
                goModels={() => goModels('asr')}
              />
            </div>
          ) : usesAsr && (
              <div className="row">
                <div className="row-label">
                  <strong>{t('home.asrModel')}</strong>
                </div>
                <div className="row-control">
                  <Select value={overview?.selected ?? ''} onChange={onSelectModel} disabled={running || installedAsr.length === 0}>
                    {installedAsr.map((m) => (
                      <option key={m.file} value={m.file}>
                        {modelOptionLabel(m, installedAsr)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
          )}
              <div className="row">
                <div className="row-label">
                  <strong>{t('home.language')}</strong>
                  <span>{t(usesAsr ? 'home.sourceLang.hint' : 'home.language.hintSub')}</span>
                </div>
                <div className="row-control">
                  <Select value={sourceLang} onChange={setSourceLang} disabled={running}>
                    {SOURCE_LANGUAGES.map((l) => (
                      <option key={l.value} value={l.value}>
                        {t(l.key)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
        </div>
      </div>

      {/* 翻译：先定用什么（不翻译 / 本地 / 云端）→ 本地要有模型、云端要有密钥 → 就绪之后才有翻译成、画面文字、字幕内容 */}
      <div className="section">
        <div className="section-title">{t('home.section.translate')}</div>
        <div className="card">
          <div className="row">
            <div className="row-label">
              <strong>{t('home.service')}</strong>
              <span>{t('home.service.hint')}</span>
            </div>
            <div className="row-control">
              <Select value={service} onChange={setService} disabled={running} wide>
                <option value="none">{t('target.none')}</option>
                <optgroup label={t('home.service.localGroup')}>
                  <option value="local">{t('home.service.localModel')}</option>
                </optgroup>
                {providers.length > 0 && (
                  <optgroup label={t('home.service.cloudGroup')}>
                    {providers.map((p) => (
                      <option key={p.id} value={`api:${p.id}`}>
                        {p.name}
                        {p.hasApiKey ? '' : t('home.service.missingKey')}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
            </div>
          </div>

          {needLlmModel && (
            <div className="card-notice">
              <ModelDownloadNotice
                unavailable={unavailableLlm}
                  needsVerification={selectedLlm?.local?.status === 'verify'}
                folderOffline={overview?.folderOnline === false}
                kind="llm"
                models={overview?.llmModels ?? []}
                downloads={downloads}
                error={modelError}
                onDownload={onDownload}
                onCancel={onCancelDownload}
                goModels={() => goModels('llm')}
              />
            </div>
          )}
          {needApiKey && (
            <div className="card-notice">
              <div className="notice notice-warn">
                <Icon name="warning" />
                <p>{t('home.notice.needKey', { name: activeProvider?.name ?? '' })}</p>
                <button className="btn" onClick={() => goModels('cloud')}>
                  {t('home.notice.goConfigure')}
                </button>
              </div>
            </div>
          )}
          {useLocal && installedLlm.length > 0 && (
            <div className="row">
              <div className="row-label">
                <strong>{t('home.llmModel')}</strong>
                <span>{t('home.llmModel.hint')}</span>
              </div>
              <div className="row-control">
                <Select value={overview?.llmSelected ?? ''} onChange={onSelectLlm} disabled={running}>
                  {installedLlm.map((m) => (
                    <option key={m.file} value={m.file}>
                      {modelOptionLabel(m, installedLlm)}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          )}

          {translating && !needLlmModel && !needApiKey && (
            <>
              <div className="row">
                <div className="row-label">
                  <strong>{t('home.targetLang')}</strong>
                  <span>{t('home.targetLang.hint')}</span>
                </div>
                <div className="row-control">
                  <Select value={targetLang} onChange={setTargetLang} disabled={running}>
                    {TARGET_LANGUAGES.filter((l) => l.value !== 'none').map((l) => (
                      <option key={l.value} value={l.value}>
                        {targetLanguageLabel(l.value, locale, t)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              {signsSupported && (
                <div className="row">
                  <div className="row-label">
                    <strong>{t('home.signs')}</strong>
                    <span>{t(platform === 'win32' ? 'home.signsHint.win' : 'home.signsHint')}</span>
                  </div>
                  <div className="row-control">
                    <button
                      className={signs ? 'switch switch-on' : 'switch'}
                      role="switch"
                      aria-checked={signs}
                      disabled={running}
                      onClick={() => setSigns((v) => !v)}
                    />
                  </div>
                </div>
              )}

              <div className="row">
                <div className="row-label">
                  <strong>{t('home.content')}</strong>
                </div>
                <div className="row-control">
                  <div className="segmented">
                    <button
                      className={content === 'translated' ? 'segmented-on' : ''}
                      disabled={running}
                      onClick={() => setContent('translated')}
                    >
                      {t('home.content.translated')}
                    </button>
                    <button
                      className={content === 'bilingual' ? 'segmented-on' : ''}
                      disabled={running}
                      onClick={() => setContent('bilingual')}
                    >
                      {t('home.content.bilingual')}
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
        <p className="section-note">
          {t('batch.settingsHint')}
          <br />
          {t('batch.perFile.hint')}
        </p>
      </div>

      <div className="section">
        <div className="queue-head">
          <div className="section-title">
            {t('batch.queue')}
            {entries.length > 0 && <span className="subnav-count">{entries.length}</span>}
          </div>
          <div className="queue-actions">
            {entries.length > 0 && (
              <span className="queue-summary">
                {t('batch.summary', { done, failed, total: entries.length })}
                <button className="btn btn-quiet link-btn" onClick={onClear}>
                  {t('batch.clear')}
                </button>
              </span>
            )}
            <button className="btn" onClick={() => void pick()}>
              <Icon name="plus" size={13} />
              {t('batch.addFiles')}
            </button>
          </div>
        </div>

        {skipped > 0 && <p className="section-note">{t('batch.duplicates', { n: skipped })}</p>}

        {/* 拖放区没了，但整页仍然接收拖放——高亮卡片是唯一的落点提示 */}
        <div className={`card queue-card ${dragOver ? 'card-dropping' : ''}`}>
          {entries.length === 0 ? (
            <p className="queue-empty">{t('batch.empty')}</p>
          ) : (
            entries.map((e) => {
              const open = openId === e.id
              const reason = plans.get(e.id)?.reason
              const summary = reason ? t(reason) : sourceSummary(e, sourceMode, sourceLang, t)
              return (
                <div
                  key={e.id}
                  className={`model-row model-row-stack queue-row queue-${e.status} ${
                    open ? 'model-row-open' : ''
                  }`}
                >
                  <div className="model-row-head">
                    <div className="model-main">
                      <div className="model-name">
                        <strong>{e.name}</strong>
                        {e.status === 'waiting' && (
                          <span className="tag tag-quiet">{t('batch.status.waiting')}</span>
                        )}
                        {e.status === 'done' && (
                          <span className="tag tag-green">{t('batch.status.done')}</span>
                        )}
                        {/* 质检只在有话要说时占位：全绿的批量列表刷一排「通过」是噪音 */}
                        {e.status === 'done' && e.result?.qc && e.result.qc.level !== 'good' && (
                          <span className={`tag ${QC_TAG[e.result.qc.level].tone}`}>
                            {t(QC_TAG[e.result.qc.level].key)}
                          </span>
                        )}
                        {e.status === 'failed' && (
                          <span className="tag tag-red">{t('batch.status.failed')}</span>
                        )}
                        {e.override && (
                          <span className="tag tag-orange">{t('batch.perFile.tag')}</span>
                        )}
                      </div>

                      {/* 折叠时也报一下这个文件会走哪条路，省得开跑了才发现走错 */}
                      {e.status === 'waiting' && summary && (
                        <div className="model-meta">
                          <span>{summary}</span>
                        </div>
                      )}

                      {e.status === 'running' && e.progress && (
                        <>
                          <div className="track queue-track">
                            <div
                              className="track-fill"
                              style={{ width: `${e.progress.percent}%` }}
                            />
                          </div>
                          <div className="model-meta">
                            <span>
                              {t(e.progress.messageKey ?? `stage.${e.progress.stage}`)} ·{' '}
                              {e.progress.percent}%
                              {eta !== null && ` · ${t('job.eta', { time: formatDuration(eta) })}`}
                            </span>
                          </div>
                        </>
                      )}

                      {e.status === 'done' && e.result && (
                        <p className="model-detail">
                          {t('file.cueCount', { n: e.result.cueCount })}
                          {e.result.translated &&
                            t('home.result.translated', {
                              n: e.result.translatedCount ?? e.result.cueCount
                            })}
                          {cacheNote(e.result, t) && ` · ${cacheNote(e.result, t)}`}
                          {e.result.qc && e.result.qc.findings.length > 0 &&
                            ` · ${qcFindingText(e.result.qc.findings[0], t)}`}
                        </p>
                      )}

                      {e.status === 'failed' && e.error && (
                        <p className="model-detail queue-error">{e.error}</p>
                      )}
                    </div>

                    <div className="model-side">
                      {/* 只有还没轮到的才让调——正在跑或跑完了再改也没用 */}
                      {e.status === 'waiting' && (
                        <button
                          className={open ? 'btn btn-on' : 'btn'}
                          onClick={() => setOpenId(open ? null : e.id)}
                        >
                          {t('batch.perFile')}
                        </button>
                      )}
                      {e.status === 'done' && e.result && (
                        <>
                          <button
                            className="btn"
                            title={t('editor.open')}
                            onClick={() => onEdit(e.path)}
                          >
                            <Icon name="edit" size={14} />
                          </button>
                          <button
                            className="btn"
                            onClick={() => window.waveSubs.revealInFinder(e.result!.outputPath)}
                          >
                            <Icon name="reveal" size={14} />
                          </button>
                        </>
                      )}
                      {e.status === 'running' && (
                        <button className="btn btn-quiet" onClick={onCancelCurrent}>
                          {t('common.cancel')}
                        </button>
                      )}
                      {e.status !== 'running' && (
                        <button
                          className="btn btn-quiet btn-danger"
                          title={t('batch.remove')}
                          onClick={() => onRemove(e.id)}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      )}
                    </div>
                  </div>

                  {open && e.status === 'waiting' && (
                    <EntryConfig
                      entry={e}
                      mode={sourceMode}
                      language={sourceLang}
                      providers={providers}
                      t={t}
                      onChange={(next) => onOverride(e.id, next)}
                    />
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>


      <div className="job-actions">
        <span className="actions-label">{t('home.format')}</span>
        <div className="segmented" title={format === 'srt' ? t('home.format.srtHint') : t('home.format.assHint')}>
          <button className={format === 'srt' ? 'segmented-on' : ''} disabled={running} onClick={() => setFormat('srt')}>
            SRT
          </button>
          <button className={format === 'ass' ? 'segmented-on' : ''} disabled={running} onClick={() => setFormat('ass')}>
            ASS
          </button>
        </div>
        <span className="spacer" />
        {running ? (
          <button className="btn btn-lg" disabled={stopping} onClick={onStop}>
            {stopping ? t('batch.stopping') : t('batch.stop')}
          </button>
        ) : (
          <button
            className="btn btn-primary btn-lg"
            disabled={!canStart}
            onClick={start}
          >
            {t('batch.start')}
          </button>
        )}
      </div>
    </div>
  )
}
