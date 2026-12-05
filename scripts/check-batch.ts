/**
 * 校验批量队列「全局设置 + 单个文件个别设置」的合并规则。
 *
 * 为什么值得单独写一份：合并错了不会报错，只会**静默产出错的字幕**——
 * 比如某个文件明明设了「不翻译」却被全局的「翻译成中文」盖回去，
 * 跑完才发现，而批量往往是挂着跑几个小时的。
 *
 * 和 check-i18n / check-css 一样是启动前的自检脚本，不引入测试框架。
 */
import { mergeBatchRequest, planBatchEntry, runBatchQueue } from '../src/renderer/src/lib/runBatchQueue'
import { batchSource, pairBatchInputs } from '../src/renderer/src/lib/batchSources'
import { matchSidecar } from '../src/shared/sidecars'
import { pickDefaultSource } from '../src/renderer/src/lib/source'
import { TARGET_LANGUAGE_CODES, targetForUiLocale } from '../src/shared/targetLanguages'
import { languageName } from '../src/main/core/translate/types'
import type { BatchEntry, JobRequest, MediaProbeInfo } from '../src/shared/types'

const GLOBAL: JobRequest = {
  language: 'auto',
  translate: true,
  targetLanguage: 'zh',
  engine: 'api',
  providerId: 'p1',
  format: 'srt',
  content: 'bilingual'
}

const videoWithSubs: MediaProbeInfo = {
  kind: 'video',
  format: 'matroska',
  durationSec: 100,
  audioStreams: [],
  subtitleStreams: [
    { subtitleIndex: 0, codec: 'subrip', textBased: true, forced: true, hearingImpaired: false },
    { subtitleIndex: 1, codec: 'subrip', textBased: true, forced: false, hearingImpaired: false }
  ]
}
const videoNoSubs: MediaProbeInfo = { ...videoWithSubs, subtitleStreams: [] }

let bad = 0
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  if (g === w) {
    console.log(`  ✓ ${name}`)
    return
  }
  bad += 1
  console.log(`  ✗ ${name}\n      得到 ${g}\n      期望 ${w}`)
}

console.log('没有个别设置时，行为和以前完全一致：')
eq(
  '有文本字幕轨 → 自动挑非强制那条',
  mergeBatchRequest(GLOBAL, undefined, videoWithSubs).source,
  { kind: 'embedded', subtitleIndex: 1 }
)
eq('没有字幕轨 → 走语音识别', mergeBatchRequest(GLOBAL, undefined, videoNoSubs).source, {
  kind: 'asr'
})
eq('全局字段原样带上', mergeBatchRequest(GLOBAL, undefined, videoNoSubs).targetLanguage, 'zh')

console.log('\n个别设置能盖掉全局：')
eq(
  '强制走识别，盖掉自动挑中的字幕轨',
  mergeBatchRequest(GLOBAL, { source: { kind: 'asr' } }, videoWithSubs).source,
  { kind: 'asr' }
)
eq(
  '指定用另一条字幕轨',
  mergeBatchRequest(GLOBAL, { source: { kind: 'embedded', subtitleIndex: 0 } }, videoWithSubs)
    .source,
  { kind: 'embedded', subtitleIndex: 0 }
)
eq('只改目标语言，其余仍跟随全局', mergeBatchRequest(GLOBAL, { targetLanguage: 'en' }, videoNoSubs), {
  ...GLOBAL,
  targetLanguage: 'en',
  source: { kind: 'asr' }
})

console.log('\n这一项不翻译（最容易写错的一条）：')
const noTrans = mergeBatchRequest(GLOBAL, { translate: false }, videoNoSubs)
eq('translate 保持 false，没被全局的 true 盖回去', noTrans.translate, false)
eq('目标语言被清掉', noTrans.targetLanguage, undefined)
eq('引擎被清掉', noTrans.engine, undefined)
eq('云端服务 id 被清掉', noTrans.providerId, undefined)
eq('导出内容强制为原文', noTrans.content, 'original')
eq('格式仍跟随全局', noTrans.format, 'srt')

console.log('\n探测信息缺失时不能崩：')
eq('拿不到轨道信息就退回识别', mergeBatchRequest(GLOBAL, undefined, undefined).source, {
  kind: 'asr'
})
eq(
  '探测失败但用户已指定字幕轨 → 仍用用户指定的',
  mergeBatchRequest(GLOBAL, { source: { kind: 'embedded', subtitleIndex: 3 } }, undefined).source,
  { kind: 'embedded', subtitleIndex: 3 }
)

console.log('\n自动选轨按语言打分（pickDefaultSource）：')
{
  const mk = (
    audioLang: string | undefined,
    subs: Array<[number, string | undefined, boolean, boolean]>
  ): MediaProbeInfo => ({
    kind: 'video',
    format: 'matroska',
    durationSec: 100,
    audioStreams: audioLang
      ? [{ audioIndex: 0, codec: 'aac', channels: 2, language: audioLang }]
      : [{ audioIndex: 0, codec: 'aac', channels: 2 }],
    subtitleStreams: subs.map(([subtitleIndex, language, forced, hearingImpaired]) => ({
      subtitleIndex,
      codec: 'subrip',
      language,
      textBased: true,
      forced,
      hearingImpaired
    }))
  })

  // 真实翻车现场：意大利语剧集第一条字幕轨是丹麦语，闭眼取第一条会拿丹麦语当原文
  eq(
    '意语音轨 + [dan, eng, ita] → 选 ita（与音轨同语言）',
    pickDefaultSource(mk('ita', [[0, 'dan', false, false], [1, 'eng', false, false], [2, 'ita', false, false]])),
    { kind: 'embedded', subtitleIndex: 2 }
  )
  eq(
    '639-2/639-1 互认：jpn 音轨匹配 ja 字幕轨',
    pickDefaultSource(mk('jpn', [[0, 'en', false, false], [1, 'ja', false, false]])),
    { kind: 'embedded', subtitleIndex: 1 }
  )
  eq(
    '音轨没有语言标记 → 保持旧行为，取第一条非强制轨',
    pickDefaultSource(mk(undefined, [[0, 'dan', false, false], [1, 'eng', false, false]])),
    { kind: 'embedded', subtitleIndex: 0 }
  )
  eq(
    '同语言的普通轨优先于听障轨（SDH 满是音效标注）',
    pickDefaultSource(mk('eng', [[0, 'eng', false, true], [1, 'eng', false, false]])),
    { kind: 'embedded', subtitleIndex: 1 }
  )
  eq(
    '只有强制轨时仍可用（强制轨只含少量翻译，最后的退路）',
    pickDefaultSource(mk('eng', [[0, 'eng', true, false]])),
    { kind: 'embedded', subtitleIndex: 0 }
  )
  eq(
    '没有任何语言匹配 → 第一条非强制轨',
    pickDefaultSource(mk('kor', [[0, 'dan', false, false], [1, 'eng', false, false]])),
    { kind: 'embedded', subtitleIndex: 0 }
  )
}

console.log('\n批量字幕来源与混合队列：')
{
  const video = '/剧集/Episode 1.mkv', external = '/剧集/Episode 1.en.srt'
  const row = (path: string, info?: MediaProbeInfo): BatchEntry => ({
    id: path, path, name: path.split('/').at(-1)!, status: 'waiting', info
  })
  const sidecar = { path: external, language: 'en', forced: false }
  const src = { kind: 'sidecar', path: external }
  const media = { ...videoNoSubs, audioStreams: [{ audioIndex: 0, channels: 2, codec: 'aac', language: 'eng' }] }
  const resources = { asr: false, llm: false, providers: [{ id: 'p1', hasApiKey: true }], activeProviderId: 'p1' }
  const subtitle = { ...videoNoSubs, kind: 'subtitle' as const, format: 'vtt' }
  eq('同名语言后缀外挂', matchSidecar(video, external), sidecar)
  eq('Windows 大小写及分隔符', matchSidecar('Z:\\SHOW\\Part.MKV', 'z:/show/part.en.SRT')?.language, 'en')
  eq('同名、不同目录保持独立', matchSidecar(video, '/别处/Episode 1.en.srt'), undefined)
  eq('不匹配相邻集', matchSidecar(video, '/剧集/Episode 10.srt'), undefined)
  eq('不把上次成品当原文', matchSidecar(video, '/剧集/Episode 1.zh.wavesubs.2.srt'), undefined)
  eq('位图文件不自动选用', matchSidecar(video, '/剧集/Episode 1.en.sup'), undefined)
  eq('只有文本外挂时无需 ASR', batchSource({ ...media, sidecars: [sidecar] }, 'auto'), src)
  eq('同拖的外挂优先', batchSource(videoWithSubs, 'auto', undefined, [sidecar]), src)
  eq('完整外挂优先于只翻标牌的强制内嵌轨', batchSource({
    ...videoWithSubs, subtitleStreams: [videoWithSubs.subtitleStreams[0]], sidecars: [sidecar]
  }, 'subtitles'), src)
  eq('无字幕的文件留待处理', batchSource(media, 'subtitles'), 'batch.noSubtitles')
  eq('只有图形字幕的文件留待处理', batchSource({ ...media, subtitleStreams: [{
    subtitleIndex: 0, codec: 'hdmv_pgs_subtitle', textBased: false, forced: false, hearingImpaired: false
  }] }, 'subtitles'), 'batch.noSubtitles')
  eq('仅字幕模式不会执行之前的 ASR 覆盖', batchSource(media, 'subtitles', { kind: 'asr' }), 'batch.noSubtitles')
  eq('切换仅字幕时可用轨道照常翻译', batchSource(videoWithSubs, 'subtitles', { kind: 'asr' }), { kind: 'embedded', subtitleIndex: 1 })
  eq('明确开启识别也能批量读独立字幕', batchSource(subtitle, 'asr'), { kind: 'file' })
  eq('没有声音也没有字幕时等用户补充', batchSource(videoNoSubs, 'auto'), 'batch.noSubtitles')
  const choices = [{ path: 'a.en.srt', language: 'en' }, { path: 'a.ja.srt', language: 'ja' }]
  eq('外挂语言匹配原音', batchSource({ ...media, sidecars: choices }, 'auto'), { kind: 'sidecar', path: 'a.en.srt' })
  eq('多个外挂未匹配时不会猜', batchSource({ ...videoNoSubs, sidecars: choices }, 'auto'), 'batch.chooseSidecar')
  eq('优先指定的语言变体', batchSource({ ...videoNoSubs, sidecars: [
    { path: '简.srt', language: 'zh-Hans' }, { path: '繁.srt', language: 'zh-Hant' }
  ] }, 'auto', undefined, [], 'zh-Hant'), { kind: 'sidecar', path: '繁.srt' })
  for (const paths of [[video, external], [external, video]]) {
    const paired = pairBatchInputs(paths.map(p => row(p)))
    eq('视频和外挂不论投入顺序只跑一次', paired.map(e => [e.path, e.attachedSubtitles]), [[video, [sidecar]]])
  }
  eq('两个同名视频不强行合并用户拖入的字幕', pairBatchInputs([row(video), row('/剧集/Episode 1.mp4'), row(external)]).length, 3)
  const plan = (entry: BatchEntry) => planBatchEntry(GLOBAL, entry, entry.info!, 'auto', resources)
  eq('没有识别模型只暂停需要它的行', plan(row(video, media)).reason, 'batch.needsAsr')
  eq('覆写到本地翻译但没有模型', plan({ ...row(external, subtitle), override: { engine: 'local' } }).reason, 'error.noLlmModel')
  eq('覆写到未配置服务', plan({ ...row(external, subtitle), override: { providerId: 'unknown' } }).reason, 'error.noApiKey')
  const optional = planBatchEntry({ ...GLOBAL, translate: false }, { ...row(external, subtitle), override: { translate: true } }, subtitle, 'subtitles', resources)
  eq('全局只提取，个别行仍能生成双语', optional.request?.content, 'bilingual')
  let entries = [row('/等待.mkv', media), row(video, { ...media, sidecars: [sidecar] }), row('内嵌.mkv', videoWithSubs)]
  const executed: string[] = []
  await runBatchQueue(GLOBAL, {
    probe: async () => subtitle,
    run: async (path, request) => {
      executed.push(request.source!.kind)
      eq('批量写出保护原件', request.batchOutput, true)
      if (executed.length === 1) entries.push(row('运行中加入.vtt'))
      return { outputPath: path, language: 'en', cueCount: 1, translated: true }
    },
    getEntries: () => entries, patch: f => { entries = f(entries) }, shouldStop: () => false, toMessage: String
  }, 'auto', resources)
  eq('混合队列在缺少识别模型时照常翻译三种字幕，含中途追加', executed, ['sidecar', 'embedded', 'file'])
  eq('等待补充和已完成项状态正确', entries.map(e => e.status), ['waiting', 'done', 'done', 'done'])
}

console.log('\n首次启动的默认翻译目标（targetForUiLocale）：')
eq('简体中文界面 → zh', targetForUiLocale('zh-Hans'), 'zh')
eq('繁体中文界面 → zh-Hant', targetForUiLocale('zh-Hant'), 'zh-Hant')
eq('挪威语界面 nb → no（后端用 no）', targetForUiLocale('nb'), 'no')
eq('德语界面 → de', targetForUiLocale('de'), 'de')
eq('带地区的 pt-BR → pt', targetForUiLocale('pt-BR'), 'pt')
eq('后端不支持的界面语言 → 英语兜底', targetForUiLocale('bn'), 'en')
eq('所有目标码都能被翻译提示词认出（不出现裸码）', TARGET_LANGUAGE_CODES.filter((c) => languageName(c) === c), [])

console.log(bad === 0 ? '\n全部通过' : `\n${bad} 条不符`)
process.exit(bad === 0 ? 0 : 1)
