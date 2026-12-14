/* Stage page: renders one Live2D talent and applies cues from the server over a WebSocket.
 *
 * Query params:  ?bg=1 paints the brand background (default is transparent for OBS);
 *                ?status=0 hides the debug status line;
 *                ?mute=1 keeps lipsync but plays no sound (the console's preview);
 *                ?caption=0 hides the on-page caption (the console draws its own);
 *                ?edit=1 lets the mouse move (drag) and scale (wheel) the model; the result is
 *                        POSTed to /transform so every page, OBS included, follows.
 *
 * Three things about pixi-live2d-display 0.5 that are easy to get wrong:
 *  1. The bundle needs the Cubism 2 runtime (live2d.min.js) loaded even for Cubism 4 models.
 *  2. It does not auto-register the PixiJS ticker; we call model.update(dt) ourselves.
 *  3. coreModel.*ParameterValueById wants CubismId handles, not strings; a string silently
 *     writes to a phantom slot. Parameters are addressed by index here.
 */
import { REACTIONS, bodyMotion, clampTransform, clipAt, cuesBetween, danceAt, eyeTarget, fitModel, gazeAt, bubblyReaction, moodFromText, mouthAt, reactionAt, talkMotion } from './core.js'
import { place, renderEdit, renderFrames } from './widgets.js'

const q = new URLSearchParams(location.search)
const editable = q.get('edit') === '1'
// ?render=1: `stage render` drives this page frame by frame (renderInit/renderFrame below). No
// WebSocket, no audio; time is a virtual clock so every frame is a function of reel time.
const rendering = q.get('render') === '1'
let vclock = 0, renderClipT = 0
const clock = () => (rendering ? vclock : performance.now())
if (q.get('bg') === '1') document.body.classList.add('opaque')
if (q.get('status') === '0') document.getElementById('status').classList.add('hidden')
const captionParam = q.get('caption') !== '0'
const showCaptions = () => captionParam && scene.captions.show
const statusEl = document.getElementById('status')
const captionEl = document.getElementById('caption')
const status = (s) => { statusEl.textContent = s }

const app = new PIXI.Application({ resizeTo: window, backgroundAlpha: 0, antialias: true })
document.body.appendChild(app.view)

// Eyes come from core.eyeTarget, which knows about models with eye-smile params.
const MOODS = {
  neutral:   { bl: 0,    br: 0,    ba: 0,    form: 0 },
  happy:     { bl: 0.6,  br: 0.6,  ba: 0,    form: 1 },
  sad:       { bl: -0.5, br: -0.5, ba: -0.6, form: -0.8 },
  angry:     { bl: -0.9, br: -0.9, ba: 0.8,  form: -0.4 },
  surprised: { bl: 0.9,  br: 0.9,  ba: 0,    form: 0.2 },
}
const lerp = (a, b, k) => a + (b - a) * k

let model = null, pidx = {}
let transform = { x: 0, y: 0, scale: 1 }
let scene = { motion: { sway: 1, speed: 1, blink: 3.7, bpm: 0 }, captions: { show: true, size: 22, x: 0.15, y: 0.78, w: 0.7, h: 0.16 }, background: { color: '', image: '' }, screen: { x: 0.025, y: 0.0694, w: 0.4, h: 0.7111, show: true }, frames: [] }
let imageTimer
let fitNow = () => {}
// Pixi resizes on the next animation frame. A window resize listener still sees the old screen.
app.renderer.on('resize', () => fitNow())
// mood -> [{id, value, blend}] from the model's .exp3 files (server finds them; see 'load' cue).
// Applied on top of the parameter-driven moods with a fade, the way Cubism's ExpressionMotion does.
let expressions = {}, expWeight = {}
let mood = 'neutral', moodAt = 0, state = 'idle', poseOn = 0, nodT = -1
// Lively motion (scene.motion.lively): the running reaction and when it started; see core.reactionAt.
let react = null, reactAt = 0, reactMoodTimer = null, gx = 0, gy = 0
let bubblyAt = -1e9 // when motion.bubbly last started a cheer
// Where fit() put the model; bodyMotion offsets are applied on top every frame. autoMood is the
// mood moodFromText set for the sentence playing now, so it is cleared when that clip ends.
let base = { x: 0, y: 0, scale: 1, h: 1 }, autoMood = null
// Hair follows the body: the sprite's last offsets and the hair's spring state (see below).
let lastRot = 0, lastDy = 0, hairV = 0, hairX = 0
// Dancing: beats count from the last scene cue, so re-sending the scene re-syncs to the music.
let beatT0 = clock(), tilt = 0, bodyTilt = 0
const cur = { bl: 0, br: 0, ba: 0, form: 0, eye: 1, smile: 0 }
let mouth = 0, analyser = null, ac = null
// Lipsync: a clip's mouth track (from the voice service) is read at the audio clock; the
// analyser is only the fallback for clips without one. See core.mouthAt.
let track = null, trackStart = 0, form = 0
const muted = q.get('mute') === '1'
const pinned = {} // param id -> value from the console's sliders; applied last, released with null

const set = (id, v) => { const i = pidx[id]; if (i !== undefined) model.internalModel.coreModel.setParameterValueByIndex(i, v) }
const add = (id, v) => { const i = pidx[id], c = model.internalModel.coreModel; if (i !== undefined && v) c.setParameterValueByIndex(i, c.getParameterValueByIndex(i) + v) }

async function load(url) {
  fitNow = () => {}
  if (model) { app.stage.removeChild(model); model.destroy(); model = null }
  const m = await PIXI.live2d.Live2DModel.from(url, { autoInteract: false })
  app.stage.addChild(m)
  // Natural size before any scale, so fitModel's math is stable across re-fits.
  m.scale.set(1)
  const natural = { w: m.width, h: m.height }
  const fit = () => {
    const f = fitModel({ w: app.screen.width, h: app.screen.height }, natural, transform)
    m.scale.set(f.scale); m.anchor.set(0.5, 0.5); m.position.set(f.x, f.y)
    base = { x: f.x, y: f.y, scale: f.scale, h: natural.h }
  }
  fitNow = fit
  fit()
  pidx = {}; m.internalModel.coreModel.getModel().parameters.ids.forEach((id, i) => { pidx[id] = i })

  let t = 0, last = clock()
  m.internalModel.on('beforeModelUpdate', () => {
    const now = clock(), dt = (now - last) / 1000; last = now; t += dt
    // Idle wander through the focus controller; Cubism physics turns it into hair/body sway.
    const { sway, speed } = scene.motion
    const ts = t * speed
    let fx = (Math.sin(ts * 0.55) * 0.35 + Math.sin(ts * 1.3) * 0.1) * sway
    let fy = Math.sin(ts * 0.4 + 1) * 0.15 * sway
    if (state === 'thinking') { fx += 0.35; fy += 0.3 }          // glance up and away
    if (state === 'working') { fy -= 0.25; fx += Math.sin(t * 6) * 0.05 } // head down, busy
    if (nodT >= 0) { fy += Math.sin(nodT * Math.PI * 2) * -0.5; nodT += dt * 2.2; if (nodT > 1) nodT = -1 }
    const d = danceAt((now - beatT0) / 1000, scene.motion.bpm, sway)
    fx += d.fx; fy += d.fy
    // Lively motion: gaze shifts (camera / content / away), a bob while talking, reactions.
    const lively = scene.motion.lively || 0
    let live = { tilt: 0, body: 0 }
    if (lively > 0) {
      const g = gazeAt(t, scene.motion.gaze || 0)
      gx = lerp(gx, g.x, 0.12); gy = lerp(gy, g.y, 0.12)
      const talk = talkMotion(mouth, t)
      const r = react ? reactionAt(react, (now - reactAt) / 1000) : null
      if (react && !r) react = null
      fx += gx * lively; fy += (gy + talk.fy) * lively
      if (r) { fx += r.fx; fy += r.fy }
      live = { tilt: talk.tilt * lively + (r ? r.tilt : 0), body: gx * 7 * lively + talk.body * lively + (r ? r.body : 0) }
      // Whole-body motion on the sprite: this rig cannot move its head vertically, so bounce,
      // lean and squash happen here instead (core.bodyMotion).
      const b = bodyMotion(t, mouth, gx, react, (now - reactAt) / 1000)
      m.position.set(base.x, base.y + b.dy * lively * base.h * base.scale)
      m.rotation = (b.rot * lively * Math.PI) / 180
      m.scale.set(base.scale * (1 + (b.sx - 1) * lively), base.scale * (1 + (b.sy - 1) * lively))
      // The rig's hair physics reads AngleX/AngleZ/BodyAngleX and writes the hair itself, so a hop
      // or lean of the whole sprite left the hair rigid. A damped spring driven by the sprite's own
      // motion feeds a little follow-through into those inputs; the physics swings the hair.
      if (dt > 0) {
        const push = ((b.rot - lastRot) * 0.08 + (b.dy - lastDy) * 40) / dt
        hairV += (push - hairX * 60 - hairV * 7) * dt
        hairX += hairV * dt
      }
      lastRot = b.rot; lastDy = b.dy
      const follow = Math.max(-1, Math.min(1, hairX)) * lively
      live.tilt += follow * 4; live.body += follow * 5
    } else if (m.rotation) {
      // Lively switched off: put the sprite back where fit() left it.
      m.rotation = 0; m.position.set(base.x, base.y); m.scale.set(base.scale)
    }
    m.internalModel.focusController.focus(fx, fy, false)
    const blink = (t % Math.max(0.5, scene.motion.blink)) < 0.12 ? 0 : 1
    const driven = expressions[mood] ? 'neutral' : mood
    const hasSmile = pidx.ParamEyeLSmile !== undefined
    const target = { ...(MOODS[driven] || MOODS.neutral), ...eyeTarget(driven, hasSmile, (clock() - moodAt) / 1000) }
    for (const k in cur) cur[k] = lerp(cur[k], target[k], 0.08)
    set('ParamEyeLOpen', cur.eye * blink); set('ParamEyeROpen', cur.eye * blink)
    if (hasSmile) { set('ParamEyeLSmile', cur.smile); set('ParamEyeRSmile', cur.smile) }
    set('ParamBrowLY', cur.bl); set('ParamBrowRY', cur.br); set('ParamBrowLAngle', cur.ba); set('ParamBrowRAngle', cur.ba)
    let level = 0, targetForm = 0
    const at = rendering ? renderClipT : ac ? ac.currentTime - trackStart - (ac.outputLatency || ac.baseLatency || 0) : null
    const tracked = track && at !== null ? mouthAt(track, at) : null
    if (tracked) { level = tracked.open; targetForm = tracked.form }
    else if (analyser) {
      const b = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(b)
      let s = 0; for (const v of b) { const d = (v - 128) / 128; s += d * d }
      level = Math.min(1, Math.sqrt(s / b.length) * 6)
    }
    mouth = lerp(mouth, level, tracked ? 0.7 : level > mouth ? 0.6 : 0.25); set('ParamMouthOpenY', mouth)
    // Vowel shape rides on top of the mood's mouth form only while the mouth is open.
    form = lerp(form, targetForm * Math.min(1, mouth * 2), 0.3)
    set('ParamMouthForm', cur.form + form * 0.7)
    for (const name in expressions) {
      expWeight[name] = lerp(expWeight[name] || 0, name === mood ? 1 : 0, 0.1)
      const w = expWeight[name]; if (w < 0.005) continue
      for (const p of expressions[name]) {
        const i = pidx[p.id]; if (i === undefined) continue
        const c = m.internalModel.coreModel.getParameterValueByIndex(i)
        const v = p.blend === 'Add' ? c + p.value * w : p.blend === 'Multiply' ? c * (1 + (p.value - 1) * w) : lerp(c, p.value, w)
        m.internalModel.coreModel.setParameterValueByIndex(i, v)
      }
    }
    // Head and body tilt ride on top of what the focus controller wrote (it sets AngleZ too).
    tilt = lerp(tilt, d.tilt, 0.3); bodyTilt = lerp(bodyTilt, d.body, 0.3)
    add('ParamAngleZ', tilt + live.tilt); add('ParamBodyAngleZ', bodyTilt)
    if (scene.motion.lively > 0) {
      // Body lean into the gaze (chb119 has BodyAngleX but no BodyAngleZ), eyes leading the head,
      // and breathing driven explicitly, since the rig's physics only takes AngleX.
      add('ParamBodyAngleX', live.body)
      add('ParamEyeBallX', gx * 0.35); add('ParamEyeBallY', gy * 0.3)
      set('ParamBreath', 0.5 + 0.5 * Math.sin(t * 2.1))
    }
    set('Param', poseOn) // chb119's pose toggle; harmless on models without it
    for (const id in pinned) set(id, pinned[id])
  })
  model = m
  status(`model ${url}\nparams ${Object.keys(pidx).length}`)
}
if (rendering) app.ticker.stop()
else app.ticker.add(() => { if (model) model.update(app.ticker.deltaMS) })
// Browsers pause requestAnimationFrame in hidden tabs. OBS never hides the page, but a plain
// browser tab in the background would freeze mid-sentence without this.
setInterval(() => { if (document.hidden && model && !rendering) { model.update(33); app.render() } }, 33)

/* ---- audio queue: clips play strictly in the order the server announced them ---- */
const queue = []
let playing = false, current = null
async function pump() {
  if (playing || !queue.length) return
  playing = true
  const cue = queue.shift()
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)()
    if (ac.state !== 'running') await ac.resume()
    const buf = await ac.decodeAudioData(await (await fetch(cue.url)).arrayBuffer())
    const src = ac.createBufferSource(); src.buffer = buf; current = src
    track = cue.mouth || null
    analyser = ac.createAnalyser(); analyser.fftSize = 512
    src.connect(analyser)
    if (muted) { const g = ac.createGain(); g.gain.value = 0; analyser.connect(g); g.connect(ac.destination) }
    else analyser.connect(ac.destination)
    if (showCaptions()) { captionEl.textContent = cue.text; captionEl.style.display = 'block' }
    // A face for the sentence from its words, unless a cue tag set one just now (motion.automood).
    if (scene.motion.automood && (mood === 'neutral' || mood === autoMood || clock() - moodAt > 4000)) {
      const md = moodFromText(cue.text)
      if (md) { mood = md; moodAt = clock(); autoMood = md }
    }
    // A bubbly talent bounces on excited happy lines, at most one cheer every few seconds.
    if (scene.motion.bubbly && !react && clock() - bubblyAt > 3500) {
      const k = bubblyReaction(cue.text, mood)
      if (k) { react = k; reactAt = clock(); bubblyAt = reactAt }
    }
    send({ type: 'playing', id: cue.id })
    await new Promise((res) => { src.onended = res; trackStart = ac.currentTime; src.start() })
  } catch (e) { status(`playback error: ${e.message}`) }
  analyser = null; current = null; track = null; captionEl.style.display = 'none'
  if (autoMood && mood === autoMood) { mood = 'neutral'; moodAt = clock() }
  autoMood = null
  send({ type: 'spoke', id: cue.id })
  playing = false
  pump()
}

async function loadExpressions(list) {
  expressions = {}; expWeight = {}
  for (const e of list) {
    const key = Object.keys(MOODS).find((m) => e.name.toLowerCase().includes(m))
    if (!key) continue
    try {
      const j = await (await fetch(e.url)).json()
      expressions[key] = (j.Parameters || []).map((p) => ({ id: p.Id, value: p.Value, blend: p.Blend || 'Add' }))
    } catch (err) { status(`expression ${e.name}: ${err.message}`) }
  }
}

/* ---- cues ---- */
function apply(cue) {
  switch (cue.type) {
    case 'load':
      loadExpressions(cue.expressions || [])
      if (cue.transform) transform = clampTransform(cue.transform)
      if (cue.scene) applyScene(cue.scene)
      load(cue.model).catch((e) => status(`load failed: ${e.message}`))
      break
    case 'transform': transform = clampTransform(cue); fitNow(); break
    case 'image': showImage(cue); break
    case 'scene': applyScene(cue.scene); break
    case 'speak': queue.push(cue); pump(); break
    case 'mood': mood = cue.mood; moodAt = clock(); break
    case 'state': state = cue.state; if (cue.detail) status(`${cue.state}: ${cue.detail}`); break
    case 'gesture': if (cue.name === 'nod') nodT = 0; else if (cue.name === 'pose') poseOn = poseOn ? 0 : 1; break
    case 'react': {
      // A short body reaction (core.REACTIONS), with its mood for as long as it lasts.
      const spec = REACTIONS[cue.kind]; if (!spec) break
      react = cue.kind; reactAt = clock()
      if (spec[1]) {
        mood = spec[1]; moodAt = clock()
        clearTimeout(reactMoodTimer)
        reactMoodTimer = setTimeout(() => { if (mood === spec[1]) { mood = 'neutral'; moodAt = clock() } }, spec[0] * 1000)
      }
      break
    }
    case 'caption': captionEl.textContent = cue.text; captionEl.style.display = cue.text ? 'block' : 'none'; break
    case 'stop': queue.length = 0; if (current) { try { current.stop() } catch {} } break
    case 'param': if (cue.value === null) delete pinned[cue.id]; else pinned[cue.id] = cue.value; break
  }
}

/** One <link> for the caption's font stylesheet (scene.captions.stylesheet), swapped when it changes. */
function useStylesheet(url) {
  let el = document.getElementById('capfont')
  if (!url) { el?.remove(); return }
  if (el?.getAttribute('href') === url) return
  if (!el) { el = document.createElement('link'); el.id = 'capfont'; el.rel = 'stylesheet'; document.head.appendChild(el) }
  el.href = url
}

function applyScene(sc) {
  beatT0 = clock()
  scene = { motion: { ...scene.motion, ...sc.motion }, captions: { ...scene.captions, ...sc.captions }, background: { ...scene.background, ...sc.background }, screen: { ...scene.screen, ...sc.screen }, frames: sc.frames ?? scene.frames }
  const shown = captionEl.style.display
  captionEl.style.cssText = scene.captions.css || ''   // the talent's own caption style, if any
  captionEl.style.display = shown
  useStylesheet(scene.captions.stylesheet)
  captionEl.style.fontSize = `${scene.captions.size}px`
  capBoxEl.style.alignItems = scene.captions.anchor === 'top' ? 'flex-start' : 'flex-end'
  if (!showCaptions()) captionEl.style.display = 'none'
  const bg = scene.background
  const img = bg.image ? (/^https?:\/\//.test(bg.image) ? bg.image : `/models/${bg.image}`) : ''
  document.body.classList.toggle('opaque', !!bg.color || !!img || q.get('bg') === '1')
  document.body.style.background = img ? `${bg.color || '#000'} url("${img}") center / cover no-repeat` : bg.color || ''
  placeWidgets()
}

/* ---- widgets: the screen (pictures the talent shows), the caption box, web-page frames ---- */
const screenEl = document.getElementById('screen')
const capBoxEl = document.getElementById('capbox')
function placeWidgets() {
  place(screenEl, scene.screen)
  place(capBoxEl, scene.captions)
  if (!scene.screen.show) screenEl.classList.remove('on')
  // A render is replayed frame by frame; a live web page in it would differ on every run.
  renderFrames(rendering ? [] : scene.frames)
  if (editable) renderEdit(scene, liveBox, (body) => fetch('/scene', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
}
/** While a widget is dragged in edit mode, move the real one with it. */
function liveBox(key, box) {
  if (key === 'screen') place(screenEl, box)
  else if (key === 'captions') place(capBoxEl, box)
  else renderFrames(scene.frames.map((f) => (`frame:${f.id}` === key ? { ...f, ...box } : f)))
}
function showImage(cue) {
  clearTimeout(imageTimer)
  if (!cue.url || !scene.screen.show) { screenEl.classList.remove('on'); return }
  const img = screenEl.querySelector('img'); const cap = screenEl.querySelector('figcaption')
  img.onload = () => screenEl.classList.add('on')
  img.src = cue.url; img.alt = cue.caption || ''
  cap.textContent = cue.caption || ''; cap.style.display = cue.caption ? 'block' : 'none'
  if (cue.seconds > 0) imageTimer = setTimeout(() => screenEl.classList.remove('on'), cue.seconds * 1000)
}

/* ---- edit mode: drag to move, wheel to scale; the server rebroadcasts to every page ---- */
if (editable) {
  let drag = null
  const push = (() => { let h; return () => { clearTimeout(h); h = setTimeout(() => fetch('/transform', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(transform) }), 120) } })()
  const view = app.view
  view.style.cursor = 'grab'
  view.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, tx: transform.x, ty: transform.y }; view.setPointerCapture(e.pointerId); view.style.cursor = 'grabbing' })
  view.addEventListener('pointermove', (e) => {
    if (!drag) return
    transform = clampTransform({ ...transform, x: drag.tx + ((e.clientX - drag.x) / app.screen.width) * 2, y: drag.ty + ((e.clientY - drag.y) / app.screen.height) * 2 })
    fitNow()
  })
  const end = () => { if (drag) { drag = null; view.style.cursor = 'grab'; push() } }
  view.addEventListener('pointerup', end); view.addEventListener('pointercancel', end)
  view.addEventListener('wheel', (e) => { e.preventDefault(); transform = clampTransform({ ...transform, scale: transform.scale * (e.deltaY < 0 ? 1.06 : 1 / 1.06) }); fitNow(); push() }, { passive: false })
}

/* ---- embedded in the console: keystrokes belong to the console, not to this page ---- */
if (window.parent !== window) {
  for (const type of ['keydown', 'keyup'])
    document.addEventListener(type, (e) => {
      window.parent.postMessage({ type: 'stage-key', event: type, key: e.key, code: e.code, repeat: e.repeat, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey }, '*')
    })
}

/* ---- offline render: the driver steps frames; reel = {load, fps, duration, clips, cues} ---- */
let reel = null, renderT = Number.NEGATIVE_INFINITY, renderClip = null
async function renderInit(r) {
  reel = r
  statusEl.classList.add('hidden')
  await loadExpressions(r.load.expressions || [])
  transform = clampTransform(r.load.transform)
  applyScene(r.load.scene)
  const settle = Math.round(1.5 * r.fps)
  vclock = ((-settle - 1) * 1000) / r.fps // the model's update hook starts its clock here
  await load(r.load.model)
  for (let k = -settle; k < 0; k++) renderFrame(k / r.fps) // let physics settle before t=0
  renderT = Number.NEGATIVE_INFINITY
  return { duration: r.duration, params: Object.keys(pidx).length }
}
function renderFrame(t) {
  if (t >= 0) for (const cue of cuesBetween(reel, renderT, t)) apply(cue)
  renderT = t
  const clip = t >= 0 ? clipAt(reel, t) : null
  if (clip !== renderClip) {
    renderClip = clip
    track = clip?.mouth || null
    captionEl.textContent = clip?.text || ''
    captionEl.style.display = clip && showCaptions() ? 'block' : 'none'
  }
  renderClipT = clip ? t - clip.t0 : 0
  vclock = t * 1000
  if (model) model.update(1000 / reel.fps)
  app.render()
}

/* ---- websocket with reconnect ---- */
let ws
function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)) }
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
  ws.onopen = () => send({ type: 'ready' })
  ws.onmessage = (ev) => { try { apply(JSON.parse(ev.data)) } catch (e) { status(`bad cue: ${e.message}`) } }
  ws.onclose = () => setTimeout(connect, 1500)
}
if (!rendering) connect()

// Autoplay policy: audio needs one user gesture in a normal browser tab. OBS's browser source
// does not enforce it. Any click on the page unlocks the AudioContext.
document.addEventListener('click', () => { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume() })
window.stage = { apply, renderInit, renderFrame, get model() { return model }, get level() { return mouth }, get form() { return form }, get tracked() { return !!track }, get transform() { return transform } }
