import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { translatorFor } from '../shared/i18n'
import { APP_STORE_REVIEW_URL, DISCUSSIONS_URL, SITE_URL, feedbackUrl, isAllowedExternalUrl } from '../shared/feedback'
import type { IpcMainInvokeEvent } from 'electron'
import { rmSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { matchSidecar, videoExtensions as VIDEO_EXTENSIONS } from '../shared/sidecars'
import { dirname, extname, join } from 'node:path'
import type {
  AppInfo,
  CloudProviderInput,
  ExportContent,
  ExportFormat,
  JobRequest,
  MediaProbeInfo,
  ModelInfo,
  ModelKind,
  ModelMoveProgress,
  ModelsOverview,
  RecordView,
  SettingsUpdate,
  SubtitleSource,
  TranslationTestResult
} from '../shared/types'
import { JobStore } from './core/jobstore'
import {
  allowMediaFile,
  allowMediaRoot,
  handleMediaRequest,
  MEDIA_SCHEME,
  mediaUrlFor
} from './media-protocol'
import { buildSegmentPreview, prunePreviewCache } from './core/preview'
import { tmpdir } from 'node:os'
import { computeQc } from './core/subtitle/qc'
import { resolveOutputPath, serializeCues } from './core/pipeline'
import { writeOutput } from './core/output'
import {
  findModelSpec,
  modelDownloadUrl,
  pickBestInstalled,
  VAD_MODEL_FILE,
  VAD_MODEL_SHA256,
  VAD_MODEL_URL,
  WHISPER_MODELS
} from './core/asr/catalog'
import { assessModelFitness, detectHardware } from './core/hardware'
import { probeMedia } from './core/media'
import { ModelLibrary, kindDir, official } from './core/modelLibrary'
import { probeModel } from './core/probeModel'
import { ModelDownloader, candidateUrls, setDownloadRegion } from './core/modelManager'
import { runSubtitleJob } from './core/pipeline'
import {
  isSubtitleFile,
  loadSubtitleFile,
  SUBTITLE_EXTENSIONS
} from './core/subtitle/import'
import {
  ffmpegPath,
  ffprobePath,
  ocrHelperPath,
  probeWindowsOcr,
  setBundledBinDirs,
  signsSupported
} from './core/tools'
import { LlamaServerManager, LocalLlamaProvider } from './core/translate/llamaServer'
import { findLocalLlmSpec, LOCAL_LLM_MODELS, pickBestInstalledLlm } from './core/translate/localCatalog'
import { createCloudProvider } from './core/translate/createProvider'
import type { TranslationProvider } from './core/translate/types'
import { localizeError } from '../shared/i18n'
import { migrateLegacyUserData } from './migrate'
import { SettingsStore, describeSystemLanguages } from './settings'
import { UpdateChecker } from './updates'

/**
 * 侧边栏轨道宽度，必须与 App.css 里 .app 的第一列保持一致。
 * 交通灯要在这条窄轨道里居中，所以位置得由它算出来，不能写死。
 */
const RAIL_WIDTH = 88
/**
 * 交通灯的实际尺寸——是从截图上量出来的，不是按文档推的。
 * 之前按「12pt 圆点 + 8pt 间隔 = 52pt」算，结果偏了 4pt：
 * Electron 里实测圆点直径 14.3pt、中心间距 23pt，整组 60pt。
 */
const TRAFFIC_LIGHTS = { width: 60, height: 14 }
/** 顶部窗口栏高度，与 App.css 里 .app 的 --titlebar-h 一致；交通灯与 Windows 窗口按钮都居中在这一行 */
const TITLEBAR_HEIGHT = 38

/**
 * 必须在 app ready 之前注册：ready 后再注册特权 scheme 会被 Electron 忽略，
 * <video> 拿不到 stream/Range 能力，症状是能加载但完全没法 seek。
 */
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { stream: true, supportFetchAPI: true, bypassCSP: true } }
])

const PREVIEW_CACHE = join(tmpdir(), 'wavesubs-preview')

/** 成品写不回视频旁边时的去处：~/Movies/Wave Subs（沙盒版靠 assets.movies 权限写这里） */
const fallbackOutputDir = (): string => join(app.getPath('videos'), 'Wave Subs')


// WAVESUBS_DEBUG_PORT：开 Chrome DevTools 协议端口，自检脚本用它给界面截图；平时不设
if (process.env.WAVESUBS_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.WAVESUBS_DEBUG_PORT)

function defaultModelsDir(): string {
  // 开发期用项目内 models/，打包后用用户数据目录
  // WAVESUBS_MODELS_DIR：自检脚本用它指到一个空目录，模拟刚装好、一个模型都没有的首次启动
  if (process.env.WAVESUBS_MODELS_DIR) return process.env.WAVESUBS_MODELS_DIR
  return app.isPackaged ? join(app.getPath('userData'), 'models') : join(process.cwd(), 'models')
}

let library: ModelLibrary
let libraryBusy = false
let activeDownloads = 0
let moving: AbortController | undefined
const scopes = new Map<string, () => void>()
const modelsDir = (): string => library.root
const llmDir = (): string => kindDir(library.root, 'llm')

function startScope(bookmark?: string): void {
  if (process.mas && bookmark && !scopes.has(bookmark)) {
    try { scopes.set(bookmark, app.startAccessingSecurityScopedResource(bookmark) as () => void) } catch { /* Relink from the file picker to renew access. */ }
  }
}
function syncScopes(): void {
  const data = settings.library
  const needed = new Set([data.bookmark, data.pending?.bookmark, ...(data.deferred ?? []).map(p => p.bookmark),
    ...(data.cleanup ?? []).flatMap(j => [j.bookmark, j.destBookmark]), ...data.entries.map(e => e.bookmark)])
  for (const bookmark of needed) startScope(bookmark)
  for (const [key, stop] of scopes) if (!needed.has(key)) { stop(); scopes.delete(key) }
}
function bindDownloaders(): void {
  const fetch = (url: string, init: RequestInit): Promise<Response> => net.fetch(url, init)
  const trackStage = library.trackDownload.bind(library)
  asrDownloader = new ModelDownloader(modelsDir(), { fetch, trackStage, prepareDir: () => library.writable('asr') })
  llmDownloader = new ModelDownloader(llmDir(), { fetch, trackStage, prepareDir: () => library.writable('llm') })
}
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  if (jobRunning || libraryBusy || activeDownloads || asrDownloader.activeFiles().length || llmDownloader.activeFiles().length) {
    throw new Error(settings.t('library.busy'))
  }
  libraryBusy = true
  try { return await action() } finally { libraryBusy = false; syncScopes() }
}


let settings: SettingsStore
let updates: UpdateChecker | null = null
let asrDownloader: ModelDownloader
let llmDownloader: ModelDownloader
const llamaManager = new LlamaServerManager()
let jobRunning = false
let jobAbort: AbortController | null = null

async function isFile(path: string): Promise<boolean> {
  return stat(path)
    .then((s) => s.isFile())
    .catch(() => false)
}

/** 随包自带的 Silero VAD 模型（bundle-deps 放进 vendor/vad/；开发态直接读仓库里的 assets/） */
function bundledVadModelPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'vendor', 'vad', VAD_MODEL_FILE)
    : join(app.getAppPath(), 'assets', VAD_MODEL_FILE)
}

/**
 * VAD 模型不到 1MB：优先从随包副本复制，没有再下载（带校验）；都不成就本次不做时间校正，不阻塞任务。
 * 以前只靠下载，大陆用户连不上 huggingface 时会悄悄丢掉时间校正，字幕明显变差却看不出原因。
 */
async function ensureVadModel(): Promise<string | undefined> {
  const bundled = bundledVadModelPath()
  if (await isFile(bundled)) return bundled
  const path = join(modelsDir(), VAD_MODEL_FILE)
  if (await isFile(path)) return path
  try {
    await asrDownloader.download(VAD_MODEL_FILE, VAD_MODEL_URL, undefined, VAD_MODEL_SHA256)
    return path
  } catch {
    return undefined
  }
}

/**
 * 是否大概率在中国大陆：系统语言里有 zh-CN，或时区是中国的。判断错了也只是下载来源的先后顺序不同——
 * 每个来源都会错开并行去试，谁先回应用谁，而且赢过的来源会被记住。
 */
function likelyMainlandChina(): boolean {
  const tags = [app.getSystemLocale?.(), app.getLocale(), ...(app.getPreferredSystemLanguages?.() ?? [])]
  if (tags.some((t) => /^zh(-hans)?-cn$/i.test(t ?? ''))) return true
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  return ['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Harbin', 'Asia/Urumqi', 'PRC'].includes(tz)
}

async function buildModelsOverview(): Promise<ModelsOverview> {
  const dir = modelsDir()
  const ldir = llmDir()
  const hardware = await detectHardware()
  const asrDownloading = new Set(asrDownloader.activeFiles())
  const llmDownloading = new Set(llmDownloader.activeFiles())

  // 目录里存的是翻译键，这里按当前界面语言解析成文案；要求那一句 Mac 与 Windows 各有一份
  const t = settings.t
  const onMac = hardware.platform === 'darwin'

  const models: ModelInfo[] = await Promise.all(
    WHISPER_MODELS.map(async ({ requirementPc, ...spec }) => ({
      ...spec,
      requirement: t(onMac ? spec.requirement : requirementPc),
      detail: t(spec.detail),
      downloadUrls: candidateUrls(modelDownloadUrl(spec.file)),
      ...await library.catalogue('asr', spec.file),
      downloading: asrDownloading.has(spec.file),
      fitness: assessModelFitness(spec, hardware)
    }))
  )
  const llmModels: ModelInfo[] = await Promise.all(
    LOCAL_LLM_MODELS.map(async ({ url, requirementPc, ...spec }) => ({
      ...spec,
      requirement: t(onMac ? spec.requirement : requirementPc),
      detail: t(spec.detail),
      downloadUrls: candidateUrls(url),
      ...await library.catalogue('llm', spec.file),
      downloading: llmDownloading.has(spec.file),
      fitness: assessModelFitness(spec, hardware)
    }))
  )

  const [customAsr, customLlm, folderOnline] = await Promise.all([library.rows('asr'), library.rows('llm'), library.online()])
  models.unshift(...customAsr)
  llmModels.unshift(...customLlm)
  const installedAsr = models.filter((m) => m.installed).map((m) => m.file)
  let selected = settings.selectedModel
  if (!selected) selected = pickBestInstalled(installedAsr)

  const installedLlm = llmModels.filter((m) => m.installed).map((m) => m.file)
  let llmSelected = settings.localLlmModel
  if (!llmSelected) {
    llmSelected = pickBestInstalledLlm(installedLlm)
  }

  return { dir, llmDir: ldir, folderOnline, hardware, selected, llmSelected, models, llmModels }
}

function resolveDownload(
  kind: ModelKind,
  file: string
): { downloader: ModelDownloader; url: string; sha256: string } {
  if (kind === 'asr') {
    const spec = findModelSpec(file)
    if (!spec) throw new Error(settings.t('error.unknownModel', { file }))
    return { downloader: asrDownloader, url: modelDownloadUrl(file), sha256: spec.sha256 }
  }
  const spec = findLocalLlmSpec(file)
  if (!spec) throw new Error(settings.t('error.unknownModel', { file }))
  return { downloader: llmDownloader, url: spec.url, sha256: spec.sha256 }
}

/**
 * 包一层 ipcMain.handle：core 深处抛出的 LocalizedError 只带翻译键，
 * 到这个边界才知道当前界面语言，统一翻成文案再回给渲染层。
 * 包在这里而不是逐个 handler 改，是为了以后新增的抛出点自动覆盖到。
 */
function handle(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: never[]) => unknown
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await fn(event, ...(args as never[]))
    } catch (err) {
      throw localizeError(err, settings.t)
    }
  })
}

function registerIpc(): void {
  handle('dialog:pickVideo', async (): Promise<string | null> => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        {
          name: settings.t('dialog.videoAndSubtitle'),
          extensions: [...VIDEO_EXTENSIONS, ...SUBTITLE_EXTENSIONS]
        },
        { name: settings.t('dialog.video'), extensions: VIDEO_EXTENSIONS },
        { name: settings.t('dialog.subtitle'), extensions: [...SUBTITLE_EXTENSIONS] }
      ]
    })
    return canceled || filePaths.length === 0 ? null : filePaths[0]
  })

  // 批量页要一次挑多个；单选那个保持原样不动
  handle('dialog:pickVideosMulti', async (): Promise<string[]> => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: settings.t('dialog.videoAndSubtitle'),
          extensions: [...VIDEO_EXTENSIONS, ...SUBTITLE_EXTENSIONS]
        },
        { name: settings.t('dialog.video'), extensions: VIDEO_EXTENSIONS },
        { name: settings.t('dialog.subtitle'), extensions: [...SUBTITLE_EXTENSIONS] }
      ]
    })
    return canceled ? [] : filePaths
  })

  handle('dialog:pickSubtitle', async () => {
    const pick = await dialog.showOpenDialog({ properties: ['openFile'], filters: [
      { name: settings.t('dialog.subtitle'), extensions: [...SUBTITLE_EXTENSIONS] }
    ] })
    return pick.canceled ? undefined : pick.filePaths[0]
  })

  handle('media:probe', async (_event, path: string, findSidecars = false): Promise<MediaProbeInfo> => {
    if (isSubtitleFile(path)) {
      const loaded = await loadSubtitleFile(ffmpegPath(), path)
      return {
        kind: 'subtitle',
        format: extname(path).slice(1).toLowerCase() || 'subtitle',
        durationSec: (loaded.cues[loaded.cues.length - 1]?.endMs ?? 0) / 1000,
        audioStreams: [],
        subtitleStreams: [],
        cueCount: loaded.cues.length,
        encoding: loaded.encoding
      }
    }
    const info = await probeMedia(ffprobePath(), path, findSidecars)
    const siblings = findSidecars ? await readdir(dirname(path), { withFileTypes: true }).catch(() => []) : []
    return {
      kind: 'video',
      format: info.format,
      durationSec: info.durationSec,
      audioStreams: info.audioStreams,
      subtitleStreams: info.subtitleStreams,
      sidecars: siblings.filter(entry => entry.isFile() || entry.isSymbolicLink())
        .flatMap(entry => matchSidecar(path, join(dirname(path), entry.name)) ?? [])
        .sort((a, b) => a.path.localeCompare(b.path))
    }
  })

  handle('models:overview', () => buildModelsOverview())

  let pickedFolder: { path: string; bookmark?: string } | undefined
  handle('models:pickFolder', () => exclusive(async () => {
    const choice = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], securityScopedBookmarks: Boolean(process.mas) })
    if (choice.canceled || !choice.filePaths[0]) return null
    const bookmark = choice.bookmarks?.[0]
    startScope(bookmark)
    const plan = await library.plan(choice.filePaths[0])
    pickedFolder = { path: plan.dir, bookmark }
    return plan
  }))
  handle('models:changeFolder', (event, path: string, move: boolean) => exclusive(async () => {
    if (!pickedFolder || pickedFolder.path !== path) throw new Error(settings.t('library.change'))
    const bookmark = pickedFolder.bookmark
    startScope(bookmark)
    await llamaManager.shutdown()
    moving = new AbortController()
    try {
      const result = await library.change(path, move, bookmark, moving.signal, (p: ModelMoveProgress) => {
        if (!event.sender.isDestroyed()) event.sender.send('models:moveProgress', p)
      })
      bindDownloaders()
      pickedFolder = undefined
      return result
    } catch (err) {
      if (moving.signal.aborted) throw new Error(settings.t('error.jobCancelled'))
      throw err
    } finally { moving = undefined }
  }))
  handle('models:cancelMove', () => moving?.abort())
  handle('models:link', (_event, kind: ModelKind, id?: string) => exclusive(async () => {
    const choice = await dialog.showOpenDialog({ properties: ['openFile'], securityScopedBookmarks: Boolean(process.mas),
      filters: [{ name: kind === 'asr' ? 'Whisper GGML' : 'GGUF', extensions: [kind === 'asr' ? 'bin' : 'gguf'] }] })
    if (choice.canceled || !choice.filePaths[0]) return null
    const bookmark = choice.bookmarks?.[0]
    startScope(bookmark)
    return library.verify(kind, choice.filePaths[0], { id, bookmark, select: true, asReference: true })
  }))
  handle('models:verify', (_event, kind: ModelKind, id: string) => exclusive(async () => {
    if (official(kind, id)) return library.verify(kind, join(kindDir(library.root, kind), id), { select: true })
    const model = (await library.rows(kind)).find(m => m.file === id)
    if (!model?.local) throw new Error(settings.t('error.unknownModel', { file: id }))
    return library.verify(kind, model.local.path, { id: model.local.origin === 'external' ? id : undefined, select: true })
  }))
  handle('models:forget', (_event, kind: ModelKind, id: string) => exclusive(async () => {
    if (kind === 'llm') await llamaManager.shutdown()
    library.forget(kind, id, (kind === 'asr' ? settings.selectedModel : settings.localLlmModel) === id)
  }))
  handle('models:download', async (event, kind: ModelKind, file: string) => {
    if (libraryBusy) throw new Error(settings.t('library.busy'))
    const { downloader, url, sha256 } = resolveDownload(kind, file)
    activeDownloads++
    try {
      await downloader.download(
        file,
        url,
        (p) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send('models:downloadProgress', { ...p, kind })
          }
        },
        sha256
      )
      await library.downloaded(kind, file, sha256)
    } finally { activeDownloads-- }
  })

  handle('models:cancelDownload', (_event, kind: ModelKind, file: string) => {
    ;(kind === 'asr' ? asrDownloader : llmDownloader).cancel(file)
  })

  handle('models:delete', (_event, kind: ModelKind, file: string) => exclusive(async () => {
    if (!official(kind, file)) throw new Error(settings.t('error.unknownModel', { file }))
    await library.canDelete(kind, file)
    if (kind === 'llm') await llamaManager.shutdown()
    await (kind === 'asr' ? asrDownloader : llmDownloader).delete(file)
    if ((kind === 'asr' ? settings.selectedModel : settings.localLlmModel) === file) settings.saveLibrary(settings.library, { kind })
  }))

  handle('models:select', (_event, kind: ModelKind, file: string) => exclusive(async () => {
    await library.resolve(kind, file)
    settings.saveLibrary(settings.library, { kind, id: file })
  }))

  handle('settings:get', () => settings.view())

  handle('settings:update', (_event, patch: SettingsUpdate) => {
    const next = settings.update(patch)
    // 交给系统级的主题开关，prefers-color-scheme 会跟着变
    if (patch.appearance !== undefined) {
      nativeTheme.themeSource = patch.appearance
      refreshTitleBarOverlay()
    }
    // 菜单文案跟着界面语言走
    if (patch.language !== undefined) buildAppMenu()
    return next
  })

  handle('shell:openPath', (_event, path: string) => shell.openPath(path))
  handle('shell:openExternal', (_event, url: string) => {
    if (!isAllowedExternalUrl(url)) throw new Error(`refused to open ${url}`)
    return shell.openExternal(url)
  })
  handle('app:info', () => appInfo())
  handle('update:status', () => updates?.current() ?? null)
  handle('update:check', () => updates?.check(true) ?? null)
  handle('update:skip', (_event, version: string) => updates?.skip(version) ?? null)

  handle('cloud:save', (_event, input: CloudProviderInput) => {
    settings.saveProvider(input)
    return settings.view()
  })

  handle('cloud:remove', (_event, id: string) => {
    settings.removeProvider(id)
    return settings.view()
  })

  handle('cloud:test', async (_event, id: string): Promise<TranslationTestResult> => {
    let config: ReturnType<SettingsStore['providerConfig']>
    try {
      config = settings.providerConfig(id)
    } catch (err) {
      // 钥匙串拒绝访问等：providerConfig 会抛已本地化的错误，原样展示
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    if (!config) return { ok: false, message: settings.t('cloudTest.noKey') }
    try {
      const provider = createCloudProvider({
        ...config,
        targetLanguage: settings.targetLanguage
      })
      const result = await provider.translateBatch([{ index: 1, text: 'Good morning.' }], {
        sourceLanguage: 'en',
        targetLanguage: settings.targetLanguage
      })
      const sample = result.get(1)
      if (!sample) return { ok: false, message: settings.t('cloudTest.noTranslation') }
      return { ok: true, message: settings.t('cloudTest.ok', { sample }) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  handle('job:cancel', () => {
    jobAbort?.abort()
  })

  handle('job:run', async (event, input: string, request: JobRequest) => {
    if (jobRunning) throw new Error(settings.t('error.jobRunning'))
    if (libraryBusy) throw new Error(settings.t('library.busy'))
    jobRunning = true
    jobAbort = new AbortController()
    try {
      const source: SubtitleSource = request.source ?? { kind: 'asr' }
      let overview: Promise<ModelsOverview> | undefined
      const defaults = (): Promise<ModelsOverview> => overview ??= buildModelsOverview()
      let modelPath: string | undefined
      let modelCacheKey: string | undefined
      if (source.kind === 'asr') {
        const id = request.model || settings.selectedModel || (await defaults()).selected
        if (!id) throw new Error(settings.t('error.noAsrModel', { dir: modelsDir() }))
        const model = await library.resolve('asr', id)
        modelPath = model.path
        modelCacheKey = model.cacheKey
      }
      const translateWanted = request.translate ?? settings.translateEnabled
      let translate:
        | { provider: TranslationProvider; targetLanguage: string; engineId: string }
        | undefined
      if (translateWanted) {
        const engine = request.engine ?? settings.translationEngine
        const targetLanguage = request.targetLanguage ?? settings.targetLanguage
        if (engine === 'local') {
          const id = settings.localLlmModel || (await defaults()).llmSelected
          if (!id) throw new Error(settings.t('error.noLlmModel'))
          const model = await library.resolve('llm', id)
          translate = {
            provider: new LocalLlamaProvider(llamaManager, model.path, targetLanguage),
            targetLanguage,
            engineId: `local|${model.cacheKey}`
          }
        } else {
          const cloud = settings.providerConfig(request.providerId)
          if (!cloud) {
            throw new Error(settings.t('error.noApiKey'))
          }
          translate = {
            provider: createCloudProvider({ ...cloud, targetLanguage }),
            targetLanguage,
            engineId: `api|${cloud.id}|${cloud.model}`
          }
        }
      }
      const exportOptions = settings.exportOptions
      const format = request.format ?? exportOptions.format
      const content = request.content ?? exportOptions.content
      const output = translate ? { format, content } : { format, content: 'original' as const }

      const result = await runSubtitleJob({
        signal: jobAbort.signal,
        input,
        modelPath,
        modelCacheKey,
        language: request.language === 'auto' ? undefined : request.language,
        vadModelPath: source.kind === 'asr' ? await ensureVadModel() : undefined,
        source,
        audioIndex: request.audioIndex,
        translate,
        output,
        cacheDir: join(app.getPath('userData'), 'jobcache'),
        fallbackOutputDir: fallbackOutputDir(),
        refreshCache: request.refreshCache,
        batchOutput: request.batchOutput,
        glossary: settings.glossary,
        signs: (request.signs ?? settings.signsEnabled) && translate && signsSupported() ? { ocrHelper: ocrHelperPath() } : undefined,
        onProgress: (p) => {
          if (!event.sender.isDestroyed()) event.sender.send('job:progress', p)
        }
      })
      return {
        outputPath: result.outputPath,
        language: result.language,
        targetLanguage: result.targetLanguage,
        cueCount: result.cueCount,
        signCount: result.signCount,
        asrDevice: result.asrDevice,
        translated: Boolean(translate),
        translatedCount: result.translatedCount,
        sourceFromCache: result.sourceFromCache,
        translationReuse: result.translationReuse,
        translationReusedCount: result.translationReusedCount,
        translationFreshCount: result.translationFreshCount,
        qc: result.qc
      }
    } finally {
      jobRunning = false
      jobAbort = null
    }
  })

  handle('shell:reveal', (_event, path: string) => {
    shell.showItemInFolder(path)
  })

  const jobStore = (): JobStore => new JobStore(join(app.getPath('userData'), 'jobcache'))

  handle('record:load', async (_event, inputPath: string): Promise<RecordView | null> => {
    const rec = await jobStore().load(inputPath)
    if (!rec) return null
    return {
      inputPath: rec.inputPath,
      language: rec.language,
      durationSec: rec.durationSec,
      // 顺手把输入文件授权给媒体协议：编辑器的直接播放模式要用
      mediaUrl: allowMediaFile(rec.inputPath),
      cues: rec.cues.map((c) => ({
        index: c.index,
        startMs: c.startMs,
        endMs: c.endMs,
        text: c.text,
        translation: c.translation,
        srcEdited: c.srcEdited,
        kind: c.kind,
        pos: c.pos,
        layout: c.layout,
        plate: c.plate,
        anchor: c.anchor,
        fontSize: c.fontSize,
        importance: c.importance
      })),
      hasTranslation: Boolean(rec.translation),
      targetLanguage: rec.translation?.targetLanguage,
      edited: rec.edited,
      qc: rec.qc
    }
  })

  handle(
    'record:save',
    async (_event, inputPath: string, cues: RecordView['cues']): Promise<boolean> => {
      const store = jobStore()
      const rec = await store.load(inputPath)
      if (!rec) return false
      /**
       * 只更新最终字幕与编辑标记：rawCues / regions / energy 是识别产物，
       * 编辑器碰不到它们。edited=true 之后这条记录不再被时间轴算法升级自动重精修
       * ——人改过的时间轴比算法新版更该保住。
       */
      rec.cues = cues.map((c): (typeof rec.cues)[number] => ({
        index: c.index,
        startMs: Math.max(0, Math.round(c.startMs)),
        endMs: Math.max(1, Math.round(c.endMs)),
        text: c.text,
        ...(c.translation ? { translation: c.translation } : {}),
        ...(c.srcEdited ? { srcEdited: true } : {}),
        ...(c.kind === 'sign' ? { kind: 'sign' as const, pos: c.pos, layout: c.layout, anchor: c.anchor, fontSize: c.fontSize, plate: c.plate, importance: c.importance } : {})
      }))
      rec.edited = true
      // 编辑之后质检结论会过期（改了时长/文本），就地重算保持诚实
      rec.qc = computeQc(rec.cues.filter((c) => c.kind !== 'sign'), rec.regions, {
        translated: Boolean(rec.translation),
        targetLanguage: rec.translation?.targetLanguage,
        asr: rec.sourceKey.startsWith('asr|')
      })
      await store.save(rec)
      return true
    }
  )

  handle(
    'preview:segment',
    async (
      _event,
      inputPath: string,
      spec: { startMs: number; endMs: number; audioIndex?: number }
    ) => {
      const built = await buildSegmentPreview(
        ffmpegPath(),
        { input: inputPath, startMs: spec.startMs, endMs: spec.endMs, audioIndex: spec.audioIndex },
        PREVIEW_CACHE
      )
      void prunePreviewCache(PREVIEW_CACHE)
      return {
        frames: built.frames.map(mediaUrlFor),
        audio: built.audio ? mediaUrlFor(built.audio) : null,
        fps: built.fps,
        offsetMs: built.offsetMs,
        durationMs: built.durationMs
      }
    }
  )

  handle(
    'record:export',
    async (
      _event,
      inputPath: string,
      output: { format: ExportFormat; content: ExportContent }
    ): Promise<string> => {
      const rec = await jobStore().load(inputPath)
      if (!rec) throw new Error(settings.t('editor.error.noRecord'))
      const outputPath = resolveOutputPath({
        input: inputPath,
        isSubtitleInput: isSubtitleFile(inputPath),
        batchOutput: rec.batchOutput,
        language: rec.language,
        targetLanguage: output.content === 'original' ? undefined : rec.translation?.targetLanguage,
        format: output.format,
        content: output.content
      })
      return writeOutput(
        outputPath,
        serializeCues(rec.cues, output.format, output.content),
        fallbackOutputDir(),
        rec.batchOutput
      )
    }
  )
}

/**
 * Windows 的窗口按钮叠加层配置。
 *
 * 背景必须全透明，主题渐变才能透上去；按钮符号的颜色则要跟着深浅色走——
 * 写死一个深色，切到深色主题后按钮会糊在深色背景上几乎看不见。
 * macOS 用不到这个（交通灯由系统按主题自己画）。
 */
function titleBarOverlay(): { color: string; symbolColor: string; height: number } {
  return {
    color: '#00000000',
    symbolColor: nativeTheme.shouldUseDarkColors ? '#e8e9f0' : '#3a3f52',
    height: TITLEBAR_HEIGHT
  }
}

/** 主题变化后重画窗口按钮；只有 Windows 需要，macOS 的交通灯是系统自己管的 */
function refreshTitleBarOverlay(): void {
  if (process.platform === 'darwin') return
  for (const win of BrowserWindow.getAllWindows()) {
    win.setTitleBarOverlay?.(titleBarOverlay())
  }
}

/** 菜单等同步场合用：不等 Windows 的 OCR 探测，signsSupported 取当下的缓存 */
function appInfoSync(): AppInfo {
  return { version: app.getVersion(), platform: process.platform, mas: Boolean(process.mas), locale: settings.resolvedLanguage, signsSupported: signsSupported() }
}

/** 给渲染层的：Windows 上先等 OCR 语言探测出结果，画面文字那一行显不显示要靠它 */
async function appInfo(): Promise<AppInfo> {
  await probeWindowsOcr()
  return appInfoSync()
}

/**
 * 自建应用菜单：不建的话 Electron 默认的「帮助」菜单指向 Electron 自己的文档，
 * 这里换成我们的反馈入口。标准项用 role，Electron 会按系统语言自动本地化。
 */
function buildAppMenu(): void {
  const t = translatorFor(settings.resolvedLanguage)
  const info = appInfoSync()
  const open = (url: string) => (): void => {
    void shell.openExternal(url)
  }
  const help: MenuItemConstructorOptions[] = [
    { label: t('help.feedback'), click: open(feedbackUrl(info.version, info.platform, info.locale)) },
    { label: t('help.discussions'), click: open(DISCUSSIONS_URL) },
    { label: t('help.website'), click: open(SITE_URL) }
  ]
  if (info.mas) help.push({ type: 'separator' }, { label: t('help.rate'), click: open(APP_STORE_REVIEW_URL) })
  if (!info.mas) help.push({ type: 'separator' }, { label: t('help.checkUpdate'), click: () => void checkUpdateFromMenu() })
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: help }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 菜单里的「检查更新…」：结果用系统对话框给。设置页里那份是主界面，这里只是个快捷入口。
 * Homebrew / Scoop 装的给升级命令，不给下载按钮——手动覆盖会和包管理器打架。
 */
async function checkUpdateFromMenu(): Promise<void> {
  if (!updates) return
  const t = translatorFor(settings.resolvedLanguage)
  const status = await updates.check(true)
  const win = BrowserWindow.getAllWindows()[0]
  const show = (opts: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> =>
    win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)
  if (status.state === 'available' && status.latest) {
    const { latest, installSource } = status
    const cmd = installSource === 'homebrew' ? 'brew upgrade --cask wavesubs' : installSource === 'scoop' ? 'scoop update wavesubs' : ''
    const canDownload = !cmd && Boolean(latest.downloadUrl)
    const buttons = [...(canDownload ? [t('update.download')] : []), t('update.notes'), t('common.cancel')]
    const r = await show({
      type: 'info',
      message: t('update.available', { version: latest.version }),
      detail: cmd
        ? `${t(installSource === 'homebrew' ? 'update.brew' : 'update.scoop')}\n${cmd}`
        : t('update.availableHint', { current: status.current }),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1
    })
    const chosen = buttons[r.response]
    if (chosen === t('update.download') && latest.downloadUrl) void shell.openExternal(latest.downloadUrl)
    else if (chosen === t('update.notes')) void shell.openExternal(latest.notesUrl)
  } else if (status.state === 'latest') {
    await show({ type: 'info', message: t('update.latest'), detail: `Wave Subs ${status.current}` })
  } else {
    await show({ type: 'warning', message: t('update.failed') })
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1060,
    height: 840,
    minWidth: 880,
    minHeight: 620,
    title: 'Wave Subs',
    /**
     * 两个平台都是「无边框 + 顶部一条 38px 的窗口栏」，窗口按钮画在这条栏里，内容从栏下面开始：
     * - macOS：hiddenInset 保留交通灯，垂直居中在栏里、水平居中在轨道列上
     * - Windows：hidden + titleBarOverlay，系统把最小化/最大化/关闭画在栏的右端。
     *   叠加层背景设成全透明，主题渐变才能透上去；高度与栏一致，按钮就不会压到内容卡片的边框。
     */
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: {
            x: Math.round((RAIL_WIDTH - TRAFFIC_LIGHTS.width) / 2),
            y: Math.round((TITLEBAR_HEIGHT - TRAFFIC_LIGHTS.height) / 2)
          }
        }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay() }),
    // 不再用系统毛玻璃：整扇窗铺的是主题渐变，材质会被完全盖住，留着只是白耗 GPU。
    // 背景色取默认配色（海雾）渐变的中间色，避免加载瞬间闪一下白底。
    // 改默认配色时这里要一起改——它不走主题变量。
    backgroundColor: '#AEC7E0',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false
    }
  })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

// A second process sharing settings could mistake a live migration for an interrupted one.
const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) { if (app.isReady()) createWindow(); return }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})
void app.whenReady().then(async () => {
  if (!primaryInstance) return
  protocol.handle(MEDIA_SCHEME, handleMediaRequest)
  allowMediaRoot(PREVIEW_CACHE)
  // 必须在 SettingsStore 之前：它一构造就会往新目录写 settings.json，
  // 那之后迁移逻辑会认为"新目录已有数据"而整个跳过，旧设置就永远搬不过来了
  // 打包版一律优先用随包的 ffmpeg / whisper / llama，而不是用户机器上可能存在的其它版本
  if (app.isPackaged) {
    const vendor = join(process.resourcesPath, 'vendor')
    /**
     * macOS 的 whisper/llama 是自编静态版，后端已链进二进制，一个目录装下所有东西。
     * Windows 用官方预编译包，whisper 和 llama 各自带同名不同版本的 ggml DLL，
     * 必须分目录放，否则 Windows 按 exe 同目录找 DLL 时会串版本。
     */
    setBundledBinDirs(
      process.platform === 'win32'
        ? [join(vendor, 'ffmpeg'), join(vendor, 'whisper'), join(vendor, 'llama'), join(vendor, 'ocr')]
        : [join(vendor, 'bin')]
    )
  } else {
    // 开发态：随包工具走 PATH，自编的 vision-ocr 在仓库里的 native/*/build
    setBundledBinDirs([join(app.getAppPath(), 'native', 'vision-ocr', 'build'), join(app.getAppPath(), 'native', 'win-ocr')])
  }
  // Windows 自带 OCR 装了哪些语言：起一个 PowerShell 要一两秒，启动时就开始探，别等到用户拖文件
  void probeWindowsOcr()
  setDownloadRegion(likelyMainlandChina())

  const moved = migrateLegacyUserData()
  if (moved.migrated) {
    console.log(
      `[migrate] 已从旧目录 subflow 迁移设置` +
        (moved.movedModels ? '，模型目录一并搬过来了' : '') +
        (moved.droppedKeys > 0
          ? `；${moved.droppedKeys} 个云端服务的 API Key 因为改名后钥匙串条目重建而失效，需要重填`
          : '')
    )
  }
  settings = new SettingsStore()
  updates = new UpdateChecker({
    skippedVersion: () => settings.skippedVersion,
    setSkippedVersion: (v) => settings.setSkippedVersion(v),
    onChange: (status) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('update:status', status)
    },
    // 开发时可以指向本地的 latest.json 试「有新版本」那条路
    url: process.env.WAVESUBS_UPDATE_URL
  })
  // 启动 5 秒后静默查一次；App Store 版由 App Store 更新，不查
  if (settings.updateCheck && !process.mas) {
    setTimeout(() => {
      void updates?.check(false)
    }, 5000)
  }
  nativeTheme.themeSource = settings.appearance
  // 「跟随系统」时用户在系统里切深浅色，这里也要跟着重画窗口按钮
  nativeTheme.on('updated', refreshTitleBarOverlay)
  console.log(`[i18n] 系统语言 ${describeSystemLanguages()} → 界面 ${settings.resolvedLanguage}`)
  // 用 Chromium 网络栈下载：认系统代理（Node 自带的 fetch 不认，开了系统代理也连不上被墙的 huggingface.co）
  library = new ModelLibrary(settings, defaultModelsDir(), (kind, path) => probeModel(kind, path, llamaManager))
  syncScopes()
  await library.recover().catch(err => console.warn('[models]', err))
  bindDownloaders()
  registerIpc()
  buildAppMenu()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  llamaManager.stop()
  // 预览帧是纯派生物，退出全删；下次要看重新生成即可
  if (primaryInstance) rmSync(PREVIEW_CACHE, { recursive: true, force: true })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
