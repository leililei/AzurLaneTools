<script lang="ts" setup>
import selector from './selector.vue'
import controller from './controller.vue'
import attribute from './attribute.vue'
import face from './face.vue'
import { load } from '@/axios/data'
import { Application, Container, FederatedPointerEvent, ImageSource, Rectangle, Sprite, Texture } from 'pixi.js'
import { AtlasAttachmentLoader, SkeletonBinary, Spine, SpineTexture, TextureAtlas } from '@esotericsoftware/spine-pixi-v8'

const cdn = import.meta.env.VITE_CDN
const route = useRoute()
const router = useRouter()
const loading = ref(true)
const ship = ref({}), skin = ref({}), attr = ref()
const name = route.params.name as string
const cur = ref(route.params.cur as string ?? name)
const ex = ref(false)
const option = ref<string[]>([])
const panel = ref('')
const faceList = ref<number[]>([])
const faceCur = ref(-1)
const hasSpine = ref(false)
const app = new Application()
const spineContainer = new Container()
const paintingContainer = new Container()
const container = ref<HTMLDivElement>()
let back: Sprite, spineBase: Sprite, paintingFace: Container | null = null
let spineChar: Spine | null = null
let spineAtlas: TextureAtlas | null = null
let ro: ResizeObserver | undefined
let loadId = 0
let ready = false
let destroyed = false

const destroyOptions = { children: true, texture: true, textureSource: true }

const destroyChildren = (target: Container | null) => {
  if (!target || target.destroyed) return
  target.removeChildren().forEach(child => child.destroy(destroyOptions))
}

const destroyAtlas = (atlas: TextureAtlas | null) => {
  atlas?.pages.forEach(page => (page.texture as SpineTexture)?.texture.destroy(true))
}

const destroySpine = () => {
  spineChar?.destroy(destroyOptions)
  spineChar = null
  destroyAtlas(spineAtlas)
  spineAtlas = null
}

const loadSource = async (url: string, pma = false) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status}`)
  const bitmap = await createImageBitmap(await res.blob(), pma ? { premultiplyAlpha: 'none' } : undefined)
  const source = new ImageSource({
    resource: bitmap,
    alphaMode: pma ? 'premultiplied-alpha' : 'premultiply-alpha-on-upload'
  })
  source.once('destroy', () => bitmap.close())
  return source
}

const loadSpine = async (target: string) => {
  const base = `${cdn}/spine/${target}`
  const [skelRes, atlasRes] = await Promise.all([
    fetch(`${base}/${target}.skel`),
    fetch(`${base}/${target}.atlas`)
  ])
  if (!skelRes.ok || !atlasRes.ok) return null
  const [skelBuf, atlasText] = await Promise.all([
    skelRes.arrayBuffer(),
    atlasRes.text()
  ])
  const atlas = new TextureAtlas(atlasText)
  try {
    await Promise.all(atlas.pages.map(async page => {
      page.setTexture(SpineTexture.from(await loadSource(`${base}/${page.name}`, page.pma)))
    }))
    const skeletonData = new SkeletonBinary(new AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(skelBuf))
    return { spine: new Spine(skeletonData), atlas }
  } catch (err) {
    destroyAtlas(atlas)
    throw err
  }
}

const setAnim = (anim: string) => {
  if (!spineChar) return
  const data = spineChar.skeleton.data
  const target = data.findAnimation(anim) ?? data.animations[0]
  if (target) spineChar.state.setAnimation(0, target.name, true)
}

const composeSprite = (source: ImageSource, mesh: string[]) => {
  const layer = new Container()
  const count = mesh.reduce((t, c) => t + (c[1] == 't' ? 1 : 0), 0)
  for (let i = 1; i <= count; i += 4) {
    let v0: number[] = mesh[i].split(' ').slice(1).map(e => Number(e))
    let v1: number[] = mesh[i + 2].split(' ').slice(1).map(e => Number(e))
    let vt0: number[] = mesh[i + count].split(' ').slice(1).map(e => Number(e))
    let vt1: number[] = mesh[i + count + 2].split(' ').slice(1).map(e => Number(e))
    vt0 = [Math.round(vt0[0] * source.width), Math.round(vt0[1] * source.height)]
    vt1 = [Math.round(vt1[0] * source.width), Math.round(vt1[1] * source.height)]
    const rectangle = new Rectangle(vt0[0], source.height - vt1[1], vt1[0] - vt0[0], vt1[1] - vt0[1])
    const sprite = new Sprite(new Texture({ source, frame: rectangle }))
    const vw = v0[0] - v1[0], vh = v1[1] - v0[1]
    sprite.scale.set(
      vw > 0 && rectangle.width > 0 ? vw / rectangle.width : 1,
      -(vh > 0 && rectangle.height > 0 ? vh / rectangle.height : 1)
    )
    sprite.position.set(-v0[0], v1[1])
    layer.addChild(sprite)
  }
  return layer
}

const loadPainting = async (target: string, json: Record<string, any>, id: number) => {
  const painting = new Container()
  const baseSize = json[target]['size'], baseView = json[target]['view'], baseScale = app.screen.height / baseView[1] * 0.9
  let faceLayer: Container | null = null
  for (const file of Object.keys(json)) {
    const size = json[file]['size'], rawSize = json[file]['rawSize'], pivot = json[file]['pivot'], position = json[file]['position']
    if (file === 'face') {
      faceLayer = new Container()
      faceLayer.scale.set(size[0] / rawSize[0], size[1] / rawSize[1])
      faceLayer.position.set(baseSize[0] / 2 - size[0] * pivot[0] + position[0], baseSize[1] / 2 - size[1] * pivot[1] + position[1])
      continue
    }
    const source = await loadSource(`${cdn}/painting/${target}/${file}.png`)
    if (id !== loadId || destroyed) {
      source.destroy()
      painting.destroy(destroyOptions)
      return null
    }
    let layer: Container
    if (json[file]['raw'] === true) {
      layer = new Container()
      const sprite = new Sprite(new Texture({ source }))
      sprite.position.set(0, sprite.height)
      sprite.scale.set(1, -1)
      layer.addChild(sprite)
    } else {
      const obj = await fetch(`${cdn}/painting/${target}/${file}-mesh.obj`).then(r => r.text())
      if (id !== loadId || destroyed) {
        source.destroy()
        painting.destroy(destroyOptions)
        return null
      }
      layer = composeSprite(source, obj.split(/\r?\n/))
    }
    layer.scale.set(size[0] / rawSize[0], size[1] / rawSize[1])
    if (file !== target) {
      layer.position.set(baseSize[0] / 2 - size[0] * pivot[0] + position[0], baseSize[1] / 2 - size[1] * pivot[1] + position[1])
    }
    painting.addChild(layer)
  }
  if (faceLayer) painting.addChild(faceLayer)
  const basePos = json[target]['position']
  painting.pivot.set(baseSize[0] / 2 + basePos[0] + baseView[0] / 2, baseSize[1] / 2 + basePos[1])
  painting.position.set(0)
  painting.scale.set(baseScale, -baseScale)
  return { painting, face: faceLayer }
}

const changeFace = async (index: number) => {
  if (!paintingFace) return
  faceCur.value = index
  if (index < 0) {
    destroyChildren(paintingFace)
    return
  }
  const targetFace = paintingFace
  const source = await loadSource(`${cdn}/paintingface/${cur.value}/${index}.png`)
  if (faceCur.value !== index || paintingFace !== targetFace || targetFace.destroyed || destroyed) {
    source.destroy()
    return
  }
  const sprite = new Sprite(new Texture({ source }))
  sprite.position.set(0, sprite.height)
  sprite.scale.set(1, -1)
  destroyChildren(targetFace)
  targetFace.addChild(sprite)
}

const handleChange = (target: string) => {
  const id = ++loadId
  loading.value = true
  hasSpine.value = false
  destroySpine()

  ;(async () => {
    const res = await fetch(`${cdn}/painting/${target}/${target}${ex.value ? '_ex' : ''}.json`)
    if (!res.ok) return
    const data = await res.json()
    if (id !== loadId || destroyed) return
    faceList.value = data['face']?.['list'] ?? []
    faceCur.value = -1
    const result = await loadPainting(target, data, id)
    if (!result) return
    if (id !== loadId || destroyed) {
      result.painting.destroy(destroyOptions)
      return
    }
    destroyChildren(paintingContainer)
    paintingFace = result.face
    paintingContainer.addChild(result.painting)
    paintingContainer.pivot.set(0)
    paintingContainer.scale.set(1)
    paintingContainer.position.set(app.screen.width / 2, app.screen.height / 2)
    app.stage.addChild(paintingContainer)
    app.stage.addChild(spineContainer)
    loading.value = false
  })()

  ;(async () => {
    const loaded = await loadSpine(target).catch(() => null)
    if (!loaded) return
    if (id !== loadId || destroyed) {
      loaded.spine.destroy(destroyOptions)
      destroyAtlas(loaded.atlas)
      return
    }
    destroySpine()
    spineChar = loaded.spine
    spineAtlas = loaded.atlas
    spineChar.scale.set(0.5)
    spineChar.position.set(spineBase.width / 2, spineBase.height - 25)
    spineContainer.addChild(spineChar)
    setAnim('stand')
    hasSpine.value = true
  })()
}

watch([cur, ex], () => {
  if (ready) handleChange(cur.value)
})

const handleBack = () => {
  panel.value = ''
  option.value = []
  paintingContainer.visible = true
  spineBase.visible = true
  if (!spineChar) return
  spineChar.scale.set(0.5)
  spineContainer.position.set(200, app.screen.height - 100)
  setAnim('stand')
}

const handleAction = (opt: string) => {
  spineChar?.state.setAnimation(0, opt, true)
}

const showSpine = () => {
  if (!spineChar) return
  panel.value = 'spine'
  paintingContainer.visible = false
  spineBase.visible = false
  spineChar.scale.set(1)
  spineContainer.position.set(app.screen.width / 3 + spineContainer.width / 2, app.screen.height / 2 + spineContainer.height / 3)
  setAnim('normal')
  option.value = spineChar.skeleton.data.animations.map(item => item.name)
}

const handleDownload = async () => {
  const url = await app.renderer.extract.base64({
    target: paintingContainer,
    format: 'png',
    quality: 1.0,
    resolution: app.renderer.resolution
  })
  const a = document.createElement('a')
  a.href = url
  a.download = cur.value
  a.click()
  a.remove()
}

onMounted(async () => {
  const el = container.value!
  const [s, k, a] = await Promise.all([
    load('ship'),
    load('skin'),
    load('ship-attr'),
    app.init({ resolution: 2, width: el.offsetWidth, height: el.offsetHeight })
  ])
  if (destroyed) {
    app.destroy(true, destroyOptions)
    return
  }
  ready = true
  el.appendChild(app.canvas)

  ro = new ResizeObserver(() => {
    if (!destroyed && container.value) {
      app.renderer.resize(container.value.offsetWidth, container.value.offsetHeight)
    }
  })
  ro.observe(el)

  el.onwheel = e => {
    paintingContainer.pivot.x += (e.offsetX / 2 - paintingContainer.position.x) / paintingContainer.scale.x
    paintingContainer.pivot.y += (e.offsetY / 2 - paintingContainer.position.y) / paintingContainer.scale.y
    paintingContainer.position.set(e.offsetX / 2, e.offsetY / 2)
    paintingContainer.scale.set(Math.min(Math.max(paintingContainer.scale.x + e.deltaY * -0.005, 0.25), 4))
  }

  paintingContainer.eventMode = 'static'
  paintingContainer.on('pointerdown', e => {
    let { x, y } = e.global
    const onMove = (e: FederatedPointerEvent) => {
      paintingContainer.position.x += e.global.x - x
      paintingContainer.position.y += e.global.y - y
      x = e.global.x
      y = e.global.y
    }
    const onUp = () => {
      paintingContainer.off('globalpointermove', onMove)
      paintingContainer.off('pointerup', onUp)
      paintingContainer.off('pointerupoutside', onUp)
    }
    paintingContainer.on('globalpointermove', onMove)
    paintingContainer.on('pointerup', onUp)
    paintingContainer.on('pointerupoutside', onUp)
  })

  ship.value = s[name]
  skin.value = k[name]
  attr.value = a[name]
  const rarity = ship.value['rarity']
  const [backSource, baseSource] = await Promise.all([
    loadSource(`${cdn}/shipbackground/${rarity}.png`),
    loadSource(`${cdn}/spinebase/${rarity > 6 ? rarity - 2 : rarity}.png`)
  ])
  if (destroyed) {
    backSource.destroy()
    baseSource.destroy()
    return
  }
  back = new Sprite(new Texture({ source: backSource }))
  back.anchor.set(0.5)
  back.scale.set(Math.max(app.screen.width / back.width, app.screen.height / back.height))
  back.position.set(app.screen.width / 2, app.screen.height / 2)
  app.stage.addChild(back)

  spineBase = new Sprite(new Texture({ source: baseSource }))
  spineBase.position.set(spineContainer.width / 2, spineContainer.height)
  spineContainer.addChild(spineBase)
  spineContainer.position.set(200, app.screen.height - 100)

  loading.value = false
  handleChange(cur.value)
})

onUnmounted(() => {
  destroyed = true
  ro?.disconnect()
  destroySpine()
  destroyChildren(paintingContainer)
  destroyChildren(spineContainer)
  if (ready) app.destroy(true, destroyOptions)
})
</script>

<template>
  <div class="profile">
    <div
      id="pixi"
      ref="container"
      v-loading="loading"
    ></div>
    <div
      class="topbar"
      v-show="panel == ''"
    >
      <selector
        v-model:name="cur"
        v-model:ex="ex"
        :skin="skin"
      />
      <el-button
        @click="router.push('/catalogue')"
        circle
      >
        <el-icon><i-ep-ArrowLeftBold /></el-icon>
      </el-button>
      <el-button
        @click="handleDownload"
        circle
      >
        <el-icon><i-ep-Download /></el-icon>
      </el-button>
      <div class="flex-grow" />
      <el-button
        @click="panel = 'face'"
        circle
        :disabled="faceList.length == 0"
      >
        <el-icon><i-ep-PictureRounded /></el-icon>
      </el-button>
      <el-button
        @click="showSpine"
        circle
        :disabled="!hasSpine"
      >
        <el-icon><i-ep-VideoPlay /></el-icon>
      </el-button>
      <el-button
        @click="panel = 'attr'"
        circle
      >
        <el-icon><i-ep-DataAnalysis /></el-icon>
      </el-button>
    </div>
    <controller
      v-show="panel == 'spine'"
      :option="option"
      @back="handleBack"
      @action="handleAction"
    />
    <face
      v-show="panel == 'face' && faceList.length != 0"
      :name="cur"
      :list="faceList"
      :current="faceCur"
      @back="panel = ''"
      @check="changeFace"
      @clear="changeFace(-1)"
    />
    <attribute
      v-if="!!attr"
      v-show="panel == 'attr'"
      :attr="attr"
      @back="panel = ''"
    />
  </div>
</template>

<style lang="scss" scoped>
.profile {
  position: relative;
  height: 100%;
  padding: $main-padding-y $main-padding-x;
  box-sizing: border-box;
}

#pixi {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  overflow: hidden;

  &:deep(canvas) {
    transform-origin: 0 0;
    scale: .5;
  }
}

.topbar {
  position: relative;
  display: flex;
  align-items: center;
  gap: $space-2;
  z-index: 1;
}

.flex-grow {
  flex: 1;
}

.el-button {
  --el-button-bg-color: #8AC8FF;
  --el-button-border-color: #8AC8FF;
  --el-button-text-color: #fff;
  --el-button-hover-bg-color: #6DB8FF;
  --el-button-hover-border-color: #6DB8FF;
  --el-button-hover-text-color: #fff;
  --el-button-disabled-bg-color: #8AC8FF;
  --el-button-disabled-border-color: #8AC8FF;
  --el-button-disabled-text-color: #fff;
  position: relative;
  z-index: 1;
  width: 40px;
  height: 40px;
  font-size: 20px;

  &.is-disabled {
    opacity: .45;
  }
}

@media screen and (max-width: 768px) {
  .profile {
    padding: $space-4;
  }
}
</style>