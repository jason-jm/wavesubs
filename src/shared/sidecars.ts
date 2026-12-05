import type { SidecarSubtitle } from './types'

// Ambiguous formats such as generic .txt/.xml and binary .sub can still be opened explicitly.
const textExtensions = new Set(['srt', 'ass', 'ssa', 'vtt', 'webvtt', 'ttml', 'dfxp', 'sbv', 'smi', 'sami', 'lrc'])
export const videoExtensions = ['mkv', 'mp4', 'mov', 'avi', 'ts', 'm2ts', 'webm', 'flv', 'wmv', 'm4v']

export function pathName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** Compare sibling names using whole stems so Episode 1 never matches Episode 10. */
export function matchSidecar(videoPath: string, path: string): SidecarSubtitle | undefined {
  const video = pathName(videoPath)
  const name = pathName(path)
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(videoPath)
  const fold = (s: string): string => windows ? s.normalize('NFC').replace(/\\/g, '/').toLowerCase() : s.normalize('NFC')
  if (fold(videoPath.slice(0, -video.length)) !== fold(path.slice(0, -name.length))) return
  const dot = name.lastIndexOf('.')
  if (dot < 1 || !textExtensions.has(name.slice(dot + 1).toLowerCase())) return
  const stem = fold(video.slice(0, video.lastIndexOf('.')))
  const candidate = fold(name.slice(0, dot))
  if (candidate === stem) return { path }
  if (!candidate.startsWith(stem + '.')) return
  const labels = candidate.slice(stem.length + 1).toLowerCase().split('.')
  let language: string | undefined
  let forced = false
  for (const label of labels) {
    if (label === 'forced') forced = true
    else if (['sdh', 'hi', 'cc'].includes(label) && (label !== 'hi' || language)) continue
    else if (!language && /^[a-z]{2,3}(?:[-_](?:[a-z]{2,4}|\d{3}))*$/i.test(label)) language = label.replace(/_/g, '-')
    else return
  }
  return { path, language, forced }
}
