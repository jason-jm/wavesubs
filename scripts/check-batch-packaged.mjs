// Drives the installed renderer with real files, a loopback API and the packaged local engine.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, parse, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export async function checkBatchSubtitles({ cdp, call, evaluate, exe, scratch, shots, original, llm }) {
  const media = join(scratch, '字幕 素材')
  const evidence = join(scratch, 'evidence')
  await Promise.all([media, shots, evidence].map(p => mkdir(p, { recursive: true })))
  const windows = process.platform === 'win32'
  const ffmpeg = windows ? join(dirname(exe), 'resources/vendor/ffmpeg/ffmpeg.exe')
    : resolve(dirname(exe), '../Resources/vendor/bin/ffmpeg')
  const mux = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true })
  const times = '00:00:00,350 --> 00:00:02,650'
  const srt = text => '1\n' + times + '\n' + text + '\n'
  const silent = join(media, '海边散步.mkv')
  const sidecar = join(media, '海边散步.en.srt')
  const embedded = join(media, '车站采访.mkv')
  const plain = join(media, '山间旅行.mkv')
  const standalone = join(media, '天气预报.vtt')
  const manuallySelected = join(media, '访谈手稿.srt')
  const embeddedText = join(scratch, 'embedded.srt')
  const forcedText = join(scratch, 'forced.srt')
  const translations = new Map([
    ['The train is here.', '火车到了。'], ['The sea is blue.', '大海是蓝色的。'],
    ['The sky is blue.', '天空是蓝色的。'], ['It will rain tomorrow.', '明天会下雨。'],
    ['Please take a seat.', '请坐。'], ['Station', '车站']
  ])
  const subtitles = new Map([
    [sidecar, srt('The sea is blue.')], [embeddedText, srt('The train is here.')],
    [forcedText, srt('Station')], [manuallySelected, srt('Please take a seat.')],
    [standalone, 'WEBVTT\n\n00:00:00.350 --> 00:00:02.650\nIt will rain tomorrow.\n']
  ])
  for (const [p, data] of subtitles) await writeFile(p, data)
  mux('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10:d=3', '-c:v', 'mpeg4', silent)
  mux('-i', silent, '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '3', '-c:v', 'copy', '-c:a', 'pcm_s16le', plain)
  mux('-i', silent, '-i', forcedText, '-i', embeddedText, '-map', '0:v', '-map', '1:s', '-map', '2:s',
    '-c:v', 'copy', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=eng',
    '-disposition:s:0', 'forced', '-disposition:s:1', 'default', embedded)

  const received = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const items = JSON.parse(JSON.parse(raw).messages.at(-1).content.split('\n').at(-1))
      const answer = items.map(({ i, t }) => {
        assert.ok(translations.has(t), 'unexpected source: ' + t)
        received.push(t)
        return { i, t: translations.get(t) }
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
    } catch (error) {
      res.writeHead(400)
      res.end(String(error))
    }
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const wait = async (expression, ms = 30000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try { if (await evaluate('Boolean(' + expression + ')')) return } catch (e) { if (!/context|navigat/i.test(e.message)) throw e }
      await sleep(150)
    }
    throw new Error('Timed out: ' + expression + '\n' + await evaluate('document.body.innerText'))
  }
  const screenshot = async name => {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(shots, name + '.png'), Buffer.from(data, 'base64'))
  }
  const drop = async paths => {
    // Chromium supplies native File objects, including their real OS paths, to the normal drop handler.
    await evaluate("(()=>{document.getElementById('qa-files')?.remove(); const q=document.createElement('input'); q.type='file'; q.multiple=true; q.hidden=true; q.id='qa-files'; document.body.append(q)})()")
    const { root } = await cdp('DOM.getDocument')
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: '#qa-files' })
    await cdp('DOM.setFileInputFiles', { nodeId, files: paths })
    await evaluate("(()=>{const q=document.querySelector('#qa-files'), dt=new DataTransfer(); for(const f of q.files)dt.items.add(f); document.querySelector('.batch-page').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));q.remove()})()")
  }
  const select = (selector, value) => evaluate('(()=>{const s=document.querySelector(' + JSON.stringify(selector) +
    '); s.value=' + JSON.stringify(value) + ";s.dispatchEvent(new Event('change',{bubbles:true})); return s.value})()")
  const button = '.batch-page button.btn-primary.btn-lg'
  const setBatch = async () => {
    await cdp('Page.reload')
    await wait("document.readyState === 'complete' && document.querySelectorAll('nav.nav .nav-item').length >= 2")
    await evaluate("document.querySelectorAll('nav.nav .nav-item')[1].click()")
    await wait("document.querySelector('.batch-page select')")
    await select('.batch-page select', 'subtitles')
    await evaluate('window.qaStages=[]; window.waveSubs.onJobProgress(p=>window.qaStages.push(p.stage)); true')
  }
  const start = async () => {
    await wait('document.querySelector(' + JSON.stringify(button) + ')?.disabled === false')
    await evaluate('document.querySelector(' + JSON.stringify(button) + ').click()')
  }
  const output = path => join(media, parse(path).name + '.zh.wavesubs.srt')
  const assertOutput = async (file, lines) => {
    const text = await readFile(file, 'utf8')
    for (const line of [times, ...lines]) assert.ok(text.includes(line), file + '\n' + text)
    return text
  }
  try {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1160, height: 1090, deviceScaleFactor: 1, mobile: false })
    const models = await call('modelsOverview')
    assert.equal(models.models.some(m => m.installed), false)
    assert.equal(models.llmModels.some(m => m.installed), false)
    const configured = await call('saveCloudProvider', { name: '字幕翻译接口测试', baseUrl: 'http://127.0.0.1:' +
      server.address().port + '/v1', model: 'fixture', protocol: 'openai', apiKey: 'loopback-fixture' })
    const providerId = configured.translation.providers.find(p => p.model === 'fixture').id
    await call('updateSettings', { language: 'zh-Hans', updateCheck: false, signsEnabled: false,
      translateEnabled: true, translation: { engine: 'api', activeProviderId: providerId, targetLanguage: 'zh' },
      export: { format: 'srt', content: 'bilingual' } })
    await setBatch()
    await drop([plain, embedded, silent, standalone])
    await wait("document.querySelectorAll('.queue-row .model-meta').length === 4 && document.querySelector('.queue-card').innerText.includes('海边散步.en.srt')")
    await screenshot('01-subtitle-sources')
    await start()
    await wait("document.querySelectorAll('.queue-done').length === 3 && document.querySelectorAll('.queue-waiting').length === 1")
    assert.deepEqual(received.toSorted(), ['The train is here.', 'The sea is blue.', 'It will rain tomorrow.'].sort())
    await screenshot('02-mixed-queue')
    for (const [path, line] of [[embedded, 'The train is here.'], [silent, 'The sea is blue.'], [standalone, 'It will rain tomorrow.']]) {
      await assertOutput(output(path), [line, translations.get(line)])
      await copyFile(output(path), join(evidence, parse(path).name + '.srt'))
    }
    const api = { language: 'auto', translate: true, targetLanguage: 'zh', engine: 'api', providerId,
      format: 'srt', content: 'bilingual', batchOutput: true, signs: false }
    const external = { ...api, source: { kind: 'sidecar', path: sidecar } }
    const cached = await call('runJob', silent, external)
    assert.equal(cached.sourceFromCache, true)
    assert.equal(cached.translationReuse, 'all')
    assert.notEqual(cached.outputPath, output(silent))
    const before = await stat(sidecar)
    await writeFile(sidecar, srt('The sky is blue.'))
    await utimes(sidecar, before.atime, before.mtime)
    const changed = await call('runJob', silent, external)
    assert.equal(changed.sourceFromCache, false)
    assert.notEqual(changed.outputPath, cached.outputPath)
    await assertOutput(changed.outputPath, ['The sky is blue.', '天空是蓝色的。'])
    await assertOutput(output(silent), ['The sea is blue.', '大海是蓝色的。'])
    assert.deepEqual((await call('probeMedia', silent, true)).sidecars.map(f => f.path), [sidecar])
    const chosen = await call('runJob', plain, { ...api, source: { kind: 'sidecar', path: manuallySelected } })
    await assertOutput(chosen.outputPath, ['Please take a seat.', '请坐。'])
    const review = join(media, '另选字幕轨.mkv')
    await copyFile(embedded, review)
    await drop([review])
    await select('.batch-page select', 'auto')
    await wait("Array.from(document.querySelectorAll('.queue-waiting')).some(e => e.innerText.includes('等待语音识别模型'))")
    await evaluate("Array.from(document.querySelectorAll('.queue-waiting')).find(e=>e.innerText.includes('另选字幕轨')).querySelector('.model-side button').click()")
    await wait("document.querySelector('.row-editing option[value=\"sub:0\"]')")
    await select('.row-editing select', 'sub:0')
    await evaluate("Array.from(document.querySelectorAll('.batch-page button')).find(b=>b.textContent.trim()==='ASS').click()")
    await screenshot('02b-per-file-track')
    await start()
    await wait("document.querySelectorAll('.queue-done').length === 4 && document.querySelectorAll('.queue-waiting').length === 1")
    const forced = join(media, '另选字幕轨.zh.wavesubs.ass')
    assert.match(await readFile(forced, 'utf8'), /0:00:00\.35,0:00:02\.65.*车站/)
    await copyFile(forced, join(evidence, '选中内嵌轨.ass'))
    await writeFile(sidecar, subtitles.get(sidecar))
    assert.ok(!(await evaluate('window.qaStages')).includes('transcribe'))

    assert.ok(llm, 'a real local translation model is required')
    await mkdir(original, { recursive: true })
    await copyFile(llm, join(original, '批量翻译.gguf'), constants.COPYFILE_FICLONE)
    await call('verifyModel', 'llm', 'root/批量翻译.gguf')
    await call('updateSettings', { translation: { engine: 'local', targetLanguage: 'zh' }, export: { format: 'srt', content: 'bilingual' } })
    await setBatch()
    await drop([sidecar])
    await wait("document.querySelectorAll('.queue-row').length === 1")
    await drop([silent])
    await wait("document.querySelectorAll('.queue-row').length === 1 && document.querySelector('.queue-card').innerText.includes('海边散步.mkv') && document.querySelector('.queue-card').innerText.includes('海边散步.en.srt')")
    await start()
    await wait("document.querySelectorAll('.queue-done').length === 1", 240000)
    const stages = await evaluate('window.qaStages')
    assert.ok(stages.includes('translate') && !stages.includes('transcribe'))
    const latest = await call('loadRecord', silent)
    assert.equal(latest.cues.length, 1)
    assert.match(latest.cues[0].translation, /[\u4e00-\u9fff]/u)
    assert.equal(latest.cues[0].startMs, 350)
    assert.equal(latest.cues[0].endMs, 2650)
    await screenshot('03-local-batch')
    await evaluate("document.querySelector('.queue-done .model-side button[title]').click()")
    await wait("Array.from(document.querySelectorAll('.editor-text')).some(e=>e.value === 'The sea is blue.')")
    await screenshot('04-local-editor')
    for (const [p, data] of subtitles) assert.equal(await readFile(p, 'utf8'), data)
    const localOutput = await call('exportRecord', silent, { format: 'srt', content: 'bilingual' })
    await assertOutput(localOutput, ['The sea is blue.', latest.cues[0].translation])
    await copyFile(localOutput, join(evidence, 'local-model.srt'))
    await writeFile(join(evidence, 'results.json'), JSON.stringify({ platform: process.platform, version: (await call('appInfo')).version,
      installedAsr: (await call('modelsOverview')).models.filter(m => m.installed).length, apiSources: received,
      readyFilesCompleted: 3, waitingForSubtitles: 1, originalsPreserved: true, cacheInvalidatedAfterEdit: true,
      localTranslation: latest.cues[0].translation, localStages: [...new Set(stages)] }, null, 2))
    console.log('PASS packaged batch translation:', process.platform, latest.cues[0].translation)
  } catch (err) {
    await screenshot('failure').catch(() => {})
    throw err
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}
