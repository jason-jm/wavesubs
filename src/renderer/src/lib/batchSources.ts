import type { BatchEntry, BatchSourceMode, MediaProbeInfo, SidecarSubtitle, SubtitleSource } from '../../../shared/types'
import { matchSidecar, pathName, videoExtensions } from '../../../shared/sidecars'
import { sameLanguage } from './languages'
import { pickDefaultSource } from './source'

export type BatchSource = SubtitleSource | 'batch.noSubtitles' | 'batch.chooseSidecar'

function selectSidecar(files: SidecarSubtitle[], language?: string): BatchSource {
  const full = files.filter(file => !file.forced)
  const candidates = full.length ? full : files
  const tag = language?.toLowerCase().replace(/_/g, '-')
  const exact = candidates.filter(file => tag && file.language?.toLowerCase().replace(/_/g, '-') === tag)
  const preferred = exact.length ? exact : candidates.filter(file => sameLanguage(file.language, language))
  const untagged = candidates.filter(file => !file.language)
  const matches = preferred.length ? preferred : untagged.length ? untagged : candidates
  return matches.length === 1 ? { kind: 'sidecar', path: matches[0].path } : 'batch.chooseSidecar'
}

export function batchSource(
  info: MediaProbeInfo, mode: BatchSourceMode, explicit?: SubtitleSource,
  attached: SidecarSubtitle[] = [], language?: string
): BatchSource {
  if (info.kind === 'subtitle') return { kind: 'file' }
  if (explicit && !(mode === 'subtitles' && explicit.kind === 'asr')) return explicit
  if (mode === 'asr') return { kind: 'asr' }
  const sourceLanguage = language && language !== 'auto' ? language : info.audioStreams[0]?.language
  if (attached.length) return selectSidecar(attached, sourceLanguage)
  const embedded = pickDefaultSource(info, sourceLanguage)
  if (embedded.kind === 'embedded') {
    const track = info.subtitleStreams.find(s => s.subtitleIndex === embedded.subtitleIndex)
    if (!track?.forced || !info.sidecars?.some(file => !file.forced)) return embedded
  }
  if (info.sidecars?.length) return selectSidecar(info.sidecars, sourceLanguage)
  return mode === 'subtitles' || !info.audioStreams.length ? 'batch.noSubtitles' : { kind: 'asr' }
}

/** A selected video and its matching subtitle are one job, even if dropped in separate steps. */
export function pairBatchInputs(entries: BatchEntry[]): BatchEntry[] {
  const videos = entries.filter(e => e.status === 'waiting' && videoExtensions.includes(pathName(e.path).split('.').pop()!.toLowerCase()))
  const additions = new Map<string, SidecarSubtitle[]>()
  const videoIds = new Set(videos.map(video => video.id))
  const paired = new Set<string>()
  for (const entry of entries) {
    if (entry.status !== 'waiting' || entry.override || videoIds.has(entry.id)) continue
    const matches = videos.flatMap(video => {
      const file = matchSidecar(video.path, entry.path)
      return file ? [{ video, file }] : []
    })
    if (matches.length !== 1) continue
    const { video, file } = matches[0]
    const files = additions.get(video.id) ?? [...(video.attachedSubtitles ?? [])]
    if (!files.some(known => known.path === file.path)) files.push(file)
    additions.set(video.id, files)
    paired.add(entry.id)
  }
  return entries.filter(entry => !paired.has(entry.id)).map(entry =>
    additions.has(entry.id) ? { ...entry, attachedSubtitles: additions.get(entry.id) } : entry)
}
