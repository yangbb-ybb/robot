import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';


const messages = document.querySelector('#messages');
const input = document.querySelector('#input');
const statusEl = document.querySelector('#status');
const stage = document.querySelector('#stage');
const viewport = document.querySelector('#viewport');
const loadTip = document.querySelector('#loadTip');
const ring = document.querySelector('#ring');
const bubble = document.querySelector('#bubble');
const hitHint = document.querySelector('#hitHint');
const moodText = document.querySelector('#moodText');
const bondBar = document.querySelector('#bondBar');
const bondText = document.querySelector('#bondText');
export const pin = document.querySelector('#pin');
export const mode = document.querySelector('#mode');

export const MOOD_LABEL = { idle: '待机', curious: '好奇', happy: '开心', shy: '害羞', thinking: '思考中', speaking: '说话中', sleepy: '犯困', annoyed: '有点晕' };
const state = {
  mood: 'idle',
  bond: Number(localStorage.getItem('assistant-bond') || 0),
  lastActive: Date.now(),
  dragging: false,
  dragStartAzimuth: null,
  dragMoved: false,
  sleeping: false,
  busy: false,
  pointer: null,
  look: { x: 0, y: 0 },
  hintAt: 0,
  bubbleTimer: null,
  moodTimer: null,
  sleepFactor: 0
};

/* ---------- 基础状态与数值 ---------- */

const saveBond = () => localStorage.setItem('assistant-bond', String(state.bond));

const updateBond = (delta) => {
  state.bond = Math.max(0, Math.min(999, state.bond + delta));
  saveBond();
  const level = Math.floor(state.bond / 40) + 1;
  bondBar.style.width = `${(state.bond % 40) / 40 * 100}%`;
  bondText.textContent = `亲和度 Lv.${level}`;
};

// 心情 -> 表情映射。用函数声明（会被提升），因为 setMood 定义在前面。

const setMood = (next, holdMs) => {
  state.mood = next;
  ring.dataset.mood = next === 'curious' ? 'idle' : next;
  moodText.textContent = `心情：${MOOD_LABEL[next] || '待机'}`;
  // NoToneMapping 下 toneMappingExposure 不生效。睡着的视觉表现交给
  // Blink 表情（applyMoodFace 里已经映射）和下面 render 里的 mixer 减速。
  state.sleepFactor = next === 'sleepy' ? 1 : 0;
  // 三维场景没起来时这个函数还不存在，心情文字照样要能改。
  if (typeof applyMoodFace === 'function') applyMoodFace(next);
  if (state.moodTimer) clearTimeout(state.moodTimer);
  if (holdMs) {
    state.moodTimer = setTimeout(() => {
      if (state.mood === next) setMood(state.sleeping ? 'sleepy' : 'idle');
    }, holdMs);
  }
};

const showBubble = (text, ms = 2600) => {
  bubble.textContent = text;
  bubble.classList.add('show');
  if (state.bubbleTimer) clearTimeout(state.bubbleTimer);
  state.bubbleTimer = setTimeout(() => bubble.classList.remove('show'), ms);
};

/* ---------- Three.js 场景 ---------- */

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 50);
let compactLayout = false;

// 取景用的当前高度（站姿 1.56 / 坐姿 1.06），由 updateFraming() 平滑推进。
// 必须定义在 applyCameraLayout 之前，否则该函数在模型加载前被调用时
// 会访问到未初始化的 let（TDZ 报错）。
const STAND_TOP = 1.56;     // 站姿头顶（脚底 y=0）
const SIT_TOP = 1.06;       // 坐姿头顶（实测 head_y 0.963 + 头发约 0.1）
let frameTop = STAND_TOP;
// 模型加载后按真实包围盒记下的取景。没有骨骼的模型用这个，
// 否则切悬浮窗时相机又会回到"站着的人"那个位置。
let fittedView = null;

const applyCameraLayout = (compact) => {
  compactLayout = Boolean(compact);
  // 普通聊天窗口和 360x400 悬浮窗口不是同一取景比例。
  // 悬浮模式需要拉远相机，否则模型会比窗口/UI 更大并被裁切。
  // 当前模型是 VRoid 系角色（身高约 1.55m、脚底 y=0），取景按这个尺度算：
  // 视锥在 target 处的高度 = 2 * dist * tan(fov/2)，fov=34 时约 0.61 * dist。
  // 坐姿/站姿的高度差异由 updateFraming() 每帧平滑处理，这里只设基准。
  if (fittedView) {
    const { center, dist } = fittedView;
    const d = dist * (compactLayout ? 1.15 : 1);
    controls?.target?.copy(center);
    camera.position.set(center.x, center.y, center.z + d);
  } else {
    const baseY = compactLayout ? 0.82 : 0.80;
    const baseDist = compactLayout ? 3.46 : 3.02;
    const ratio = (typeof frameTop === 'number' ? frameTop : 1.56) / 1.56;
    controls?.target?.set(0, baseY * ratio, 0);
    camera.position.set(0, baseY * ratio, baseDist * ratio);
  }
  camera.updateProjectionMatrix();
};
camera.position.set(0, 0.80, 3.02);

let faceMesh = null, faceIndex = {}, mouthPhase = null;
let leftHandBone = null, rightHandBone = null;
let spinSpeed = 0;
let model = null, mixer = null, headBone = null, clips = {}, skeletonMeshes = [];
let sitting = false;
let baseAction = null, currentAction = null;
const COMPACT_MAX_WIDTH = 560;
let explicitNormal = false;
let controls = null;
let root = null;
const bounce = (strength = 1) => {
  const t0 = performance.now();
  const hop = (now) => {
    const t = (now - t0) / 420;
    if (t >= 1) { root.position.y = 0; return; }
    root.position.y = Math.sin(t * Math.PI) * 0.035 * strength;
    requestAnimationFrame(hop);
  };
  requestAnimationFrame(hop);
};
let renderer = null;
// 动作函数定义在下面的 try 里。try 失败时它们不存在，
// 聊天按钮不能因此报错，所以只往这个对象里登记成功创建的函数。
const poses = {};
try {
renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
// 这个模型的材质实测是 MeshPhysicalMaterial（PBR 受光材质），
// 不是之前注释里以为的 KHR_materials_unlit。这点很关键：
// unlit 不吃光照，PBR 完全依赖光照。所以亮度问题必须靠灯光解决。
//
// 用 ACESFilmic 做色调映射，动态范围更自然，高光不会生硬截断。
// 曝光 0.95 略微压暗：PBR + ACES 在 1.0 附近最容易显得"白到没细节"，
// 往回收一点能让布料褶皱和皮肤层次重新出来。
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.95;
viewport.appendChild(renderer.domElement);

// 光照（PBR 材质的亮度全靠这里）
//
// 调过两轮，记下结论免得反复：
//   v1  Hemi 0.7  / Key 0.9  / Fill 0.35 → 太暗，白衣服变深灰
//   v2  Hemi 2.2  / Key 2.6  / Fill 2.0  → 太亮，白衣服糊成一片白
//   v3（当前）统一往回收，整体压到 60% 左右，保留方向感的但不刺眼
//
// 柔和的要点不是单纯降亮度，而是"主光别太猛 + 补光跟上"：
// 主光一强，衣服正面就死白；补光一弱，侧面又掉进暗部。
// 现在两者比值从 1.3:1 缩到 1.25:1，过渡更平缓。
scene.add(new THREE.HemisphereLight(0xeef4fb, 0x5a6472, 1.35));

const keyLight = new THREE.DirectionalLight(0xfff6ee, 1.55);
keyLight.position.set(1.6, 2.4, 2.2);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xdce8f5, 1.24);
fillLight.position.set(-1.8, 1.2, 1.8);
scene.add(fillLight);

// 轮廓光：从后上方勾边，避免角色在深色背景上"糊"成一片。
// 强度压得比较含蓄，它是勾边用的，加多了会让头发边缘发白。
const rimLight = new THREE.DirectionalLight(0xe8f0ff, 0.72);
rimLight.position.set(-0.8, 2.0, -2.4);
scene.add(rimLight);

controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.80, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.enableZoom = false;
controls.enablePan = false;
controls.minPolarAngle = 0.9;
controls.maxPolarAngle = 1.85;
controls.rotateSpeed = 0.9;

root = new THREE.Group();
scene.add(root);

// 朝向层。默认【不转】，模型朝哪就朝哪。
//
// 这里踩过一个坑：早先无条件把这一层转 180 度，理由是
// "VRM 0.x 规范面部朝 -Z，相机在 +Z，要转半圈"。
// 那个理由是成立的 —— 但只对 VRM 导出的模型成立。
// 现在这个 assistant.glb 是 Blender 直接导出的普通网格
// （asset.generator = "Khronos glTF Blender I/O"，无 VRM 扩展，
//  无骨骼无动画），它的正面本来就在 +Z，再转半圈就变成背对用户了。
//
// 所以改成：先按 0 度摆好，加载完检测到确实是 VRM 0.x 才补转 180 度
// （见下面 GLB 加载回调里的 detectVrmFacing）。这样换回 VRoid 素材也
// 不会重新背对。
//
// 另外必须单独一层：下面是 spinSpeed 的"拖动后余旋"，写法是
// root.rotation.y *= 0.94（衰减回 0）。如果把定角直接写在 root 上，
// 第一帧就会被衰减掉，模型会自己转回背面。
const facing = new THREE.Group();
facing.rotation.y = 0;
root.add(facing);

const LOOK_SIGN = { yaw: 1, pitch: 1 };
let clock = new THREE.Clock();

// 动作别名。模型换了动作库后，代码里按语义调用的名字要能落到实际 clip 上，
// 不要散落一堆 if 判断。resolveClip 找不到就返回 null，调用方自然退回兜底。
const clipAlias = {};
const resolveClip = (name) => {
  if (!name) return null;
  if (clips[name]) return name;
  for (const alt of clipAlias[name] || []) if (clips[alt]) return alt;
  return null;
};
const setClipAlias = () => {
  Object.assign(clipAlias, {
    Smile: ['Smile', 'Happy', 'Joy'],
    Happy: ['Happy', 'Smile', 'Joy'],
    WaveLeft: ['WaveLeft', 'Wave'],
    Wave: ['Wave'],
    Sit: ['Sit', 'IdleBreath'],
    Think: ['Think', 'Nod'],
    IdleBreath: ['IdleBreath', 'Idle'],
    Talk: ['Talk', 'IdleBreath'],
  });
};

const resize = () => {
  if (!renderer) return;
  const w = viewport.clientWidth || 1, h = viewport.clientHeight || 1;
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
};
new ResizeObserver(resize).observe(viewport);
resize();

// 窗口尺寸变化时，立刻按宽度把紧凑样式套上，不等主进程的 IPC。
//
// 修的是"缩小瞬间先露出一块深色、过一下才消失"：
// 主进程 setSize 是同步生效的（窗口立刻变小），而 window:mode-changed
// 是异步 IPC，要等下一轮才到渲染进程。这中间的几十毫秒里，窗口已经是
// 360×400，页面却还是正常模式的深色卡片 —— 用户看到的就是
// "先有背景色，再消失"。
//
// 窗口宽度从 1180 掉到 360 这件事，页面自己就能观测到，不需要谁通知，
// 所以这里做一层兜底：万一 IPC 迟到，宽度也能把样式掰正。
// 主动路径仍然是点击时先切 class（见下面的 mode 点击处理），
// 那条路径不依赖任何事件时序，才是真正消掉中间态的地方。

// 把 <head> 里那段同步判断（compact-boot）落到 body 上。
// 那段负责"第一帧别画深色"，这里负责"JS 起来后走正常路径"。
// 两处都做，是因为 head 那段为了让首帧透明用了 !important 内联样式，
// 而后续的所有逻辑（相机、标签、布局）都认 body.compact，必须同步过来。
if (document.documentElement.classList.contains('compact-boot')) {
  document.body.classList.add('compact');
}

const syncModeByWidth = () => {
  // 只做一件事：窗口处在悬浮尺寸时，确保背景是透明的。
  //
  // 绝不反向操作（不去掉 compact），因为"退出悬浮"只有一条合法路径：
  // 用户点击或托盘菜单。宽度变大不代表用户想回完整窗口——
  // 主进程恢复尺寸时也会触发这里，两边都改就会互相打架。
  if (window.innerWidth <= COMPACT_MAX_WIDTH) document.body.classList.add('compact');
};
window.addEventListener('resize', syncModeByWidth);
// 光靠 resize 事件不够可靠。
//
// 实测在软件渲染（以及某些合成器节流场景）下，窗口从 1180 缩到 360
// 可能只触发一次 resize，而且会晚到几百毫秒；一旦那一次因为页面
// 还在初始化而错过，就再也不会重试 —— 结果就是窗口已经小了，
// 页面却停在正常模式的深色圆角卡片上，正好是"透明背景没了"的样子。
//
// 要实现的效果有两条，而且这两条会互相打架，得同时满足：
//
//   1) 窗口窄了（不管是缩过去的，还是一启动就是窄的），背景必须是透明的；
//   2) 用户点了"还原"后，不能有任何东西把 compact 加回来。
//
// 难点在第 2 条：点"还原"时页面会先同步去掉 compact，而主进程要过几十
// 毫秒才把窗口放大，这中间页面确实还是 360 宽。所以"只看宽度就补 compact"
// 一定会把用户刚点的还原顶掉。
//
// 这里踩过一个大坑：早先用"宽度发生变化才允许补"来绕这个矛盾，结果
// 【窗口一启动就是悬浮尺寸】时宽度从头到尾没变过，补偿永远不触发 ——
// 页面就一直停在正常模式的深色圆角卡片上。这正是"透明背景没了"。
//
// 所以别再靠宽度变化与否来推断意图。改成记一个显式意图：
//   explicitNormal = true  表示用户已明确要求回完整窗口；
//   其余情况（未表态、或要求悬浮）都允许按宽度补 compact。
// 这样启动即窄能补、缩过去能补、点了还原不会被顶掉，三条都对。
const checkWidth = () => {
  const width = window.innerWidth;
  // 宽度回到完整窗口尺寸：意图标记立刻失效，下次缩小照常补。
  //
  // 这一句必须**每次**都先执行，不能等到 narrow 的分支里才判断。踩过的坑：
  // 点还原时页面先把标记置 true，而主进程放大窗口后 innerWidth 更新会有
  // 几十毫秒延迟；若只在 narrow 分支里清除标记，那一次判到大宽度时
  // 标记还没被清，之后再次缩小就再也不补 compact 了 —— 表现为"第二次
  // 缩小又不透明了"。
  if (width > COMPACT_MAX_WIDTH) {
    explicitNormal = false;
    return;
  }
  // 用户已明确要求回完整窗口（此刻窗口还没放大），不要顶掉他的操作
  if (explicitNormal) return;
  document.body.classList.add('compact');
};
// 两条通道一起盯，谁先到都算数：
//
//   · requestAnimationFrame：平时逐帧，最快；
//   · setInterval：requestAnimationFrame 在窗口被遮挡、窗口失焦、
//     或合成器降频时会【整段暂停】，那时它就不再是兜底而是彻底停摆。
//
// 间隔取 120ms：这里只读一次 innerWidth 再比一个数字，开销可以忽略；
// 换来的是最坏情况下 120ms 内一定纠正过来。重复调用无副作用
//（syncModeByWidth 本身就是幂等的加类操作）。
(function frameWatch() {
  checkWidth();
  requestAnimationFrame(frameWatch);
})();
setInterval(checkWidth, 120);

new GLTFLoader().load('/assets/assistant.glb', (gltf) => {
  model = gltf.scene;

  // 只对真正的 VRM 0.x 模型补转 180 度。
  //
  // VRM 0.x 规范要求角色面部朝 -Z（这是它和 glTF 惯例相反的著名设计），
  // 所以从 VRoid 导出的 .vrm / .glb 放进 three.js 必须转 180 度才面向相机。
  // 官方 @pixiv/three-vrm 的 rotateVRM0() 做的就是这件事。
  //
  // 但普通 glTF/GLB（Blender 直接导出）不受这个约束，正面本来就在 +Z。
  // 统一转 180 度会把普通模型变成背对用户 —— 这就是之前的问题。
  //
  // 判定依据：VRM 0.x 会在 glTF 的 extensions 里挂 VRM / VRMC_vrm 扩展，
  // 并且 userData 里会带 vrm 数据。两者都没有就按普通模型处理。
  const parseResult = gltf.parser && gltf.parser.json ? gltf.parser.json : {};
  const used = parseResult.extensionsUsed || [];
  const isVrm = used.some((e) => /^VRM/i.test(e)) || Boolean(gltf.userData && gltf.userData.vrm);
  if (isVrm) {
    facing.rotation.y = Math.PI;
    console.info('[assistant] 检测到 VRM 0.x 模型，已补转 180 度（VRM 面部朝 -Z）');
  } else {
    facing.rotation.y = 0;
  }

  facing.add(model);
  // 注意：不要对 gltf.scene 做缩放归一化。SkinnedMesh 的 bindMatrix 在
  // 加载时已固定，且 Box3.setFromObject 对蒙皮网格拿到的是未蒙皮的
  // bind-pose 包围盒，据此缩放会把模型放大几十倍并彻底破坏蒙皮。
  // 取景统一由相机参数处理。
  gltf.animations.forEach((clip) => { clips[clip.name] = clip; });
  mixer = new THREE.AnimationMixer(model);
  mixer.addEventListener('finished', () => backToIdle());
  model.traverse((o) => {
    if (o.isMesh || o.isSkinnedMesh) {
      skeletonMeshes.push(o);
      // 贴图颜色空间修正（发灰/偏暗的真正原因之一）。
      //
      // three.js r152+ 默认 outputColorSpace 是 sRGB，但贴图的默认
      // colorSpace 是 NoColorSpace —— 也就是"当成线性数据用"。
      // 于是贴图里 sRGB 编码的颜色被当成线性值，再被 sRGB 输出编码一次，
      // 结果整体被压暗、饱和度掉光，表现为皮肤发灰、白衣服变脏灰。
      // glb 里的贴图本来就是 sRGB 编码的，必须显式标出来。
      const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
      for (const m of mats) {
        for (const key of ['map', 'emissiveMap', 'specularMap', 'normalMap', 'alphaMap']) {
          const tex = m[key];
          if (tex && tex.isTexture && key !== 'normalMap' && key !== 'alphaMap') {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.needsUpdate = true;
          }
        }
        // unlit 材质在 three 里是 MeshBasicMaterial；这个模型是 MeshPhysicalMaterial，
      // 不需要额外乘色，亮度靠上面的灯光解决。
        m.needsUpdate = true;
      }
      // 表情通道：Blender 导出时已把 target_0..55 改名为 VRM 预设名
      // （Joy/Fun/Angry/Sorrow/Surprised/Blink/A/I/U/E/O…）。
      if (o.morphTargetDictionary && o.morphTargetInfluences) {
        faceMesh = o;
        faceIndex = o.morphTargetDictionary;
      }
    }
    if (o.isSkinnedMesh) o.frustumCulled = false;
    if (o.isBone) {
      // 兼容三套命名：Mixamo 的 mixamorigHead、Overte 的 Head、
      // VRoid 的 J_Bip_C_Head / J_Bip_L_Hand。
      const n = o.name.replace(/:/g, '');
      if (!headBone && (/^(mixamorig)?Head$/i.test(n) || /(^|_)Head$/.test(n)) && !/top_end/i.test(n)) headBone = o;
      if (!leftHandBone && (/^(mixamorig)?LeftHand$/i.test(n) || /(^|_)L_Hand$/.test(n))) leftHandBone = o;
      if (!rightHandBone && (/^(mixamorig)?RightHand$/i.test(n) || /(^|_)R_Hand$/.test(n))) rightHandBone = o;
    }
  });
  if (!headBone) {
    model.traverse((o) => {
      if (o.isBone && /head/i.test(o.name) && !/top_end/i.test(o.name) && !headBone) headBone = o;
    });
  }
  setClipAlias();
  const idle = clips.Idle || gltf.animations[0];
  if (idle) {
    baseAction = mixer.clipAction(idle);
    baseAction.setLoop(THREE.LoopRepeat).play();
    currentAction = baseAction;
  }
  loadTip.remove();
  initExpression();
  // 取景按模型自己的包围盒来，不按"站立的人"假设。
  // 现在这个 glb 是平放的道具（长约 1.2、高只有 0.3，还绕 X 转了 90 度），
  // 相机若仍盯着 y=0.8、距离 3 米，它就缩成画面底部的一条缝。
  const bounds = new THREE.Box3().setFromObject(model);
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  if (size.length() > 0.001) {
    const fit = Math.max(size.x, size.y, size.z);
    frameTop = Math.max(0.2, center.y + size.y / 2);
    const dist = fit / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) * 1.35;
    fittedView = { center: center.clone(), dist };
    controls.target.copy(center);
    camera.position.set(center.x, center.y, center.z + dist);
    camera.near = Math.max(0.01, dist / 100);
    camera.far = dist * 20;
    camera.updateProjectionMatrix();
    console.info('[assistant] 按包围盒取景',
      'size', size.toArray().map(n => Number(n.toFixed(3))),
      'center', center.toArray().map(n => Number(n.toFixed(3))));
  }
  onModelReady();
}, undefined, () => {
  loadTip.textContent = '模型加载失败，检查资源文件';
  statusEl.textContent = '模型加载失败';
});

const onModelReady = () => {
  updateBond(0);
  setTimeout(() => { if (!state.sleeping) showBubble('我准备好了，随时可以开始。', 2600); }, 600);
};

/* ---------- 动作播放与混合 ---------- */

const backToIdle = () => {
  if (!mixer) return;
  // 坐姿是持续状态，不能被一次性动作的 finished 事件顶掉
  if (sitting) return;
  const idle = baseAction;
  if (currentAction && currentAction !== idle) {
    currentAction.fadeOut(0.18);
    idle.reset().fadeIn(0.18).play();
    currentAction = idle;
  }
};

const playAction = (name, { hold = 0 } = {}) => {
  if (!mixer) return false;
  const key = resolveClip(name);
  if (!key) return false;
  const next = mixer.clipAction(clips[key]);
  next.setLoop(THREE.LoopOnce);
  next.clampWhenFinished = false;
  if (currentAction && currentAction !== next) currentAction.fadeOut(0.15);
  next.reset().fadeIn(0.15).play();
  currentAction = next;
  return true;
};

/* ---------- 表情与口型 ---------- */
// 表情走 morphTarget 通道，和骨骼动画互不干扰，所以可以在动作播放期间
// 同时改表情，不会被 mixer 覆盖（这也是 VRM 生态的通行做法）。

const EXPR = {};            // 语义名 -> morph 名字
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const exprTarget = {};      // morph 名字 -> 当前值（用于平滑逼近）
const EXPR_KEYS = ['Joy', 'Fun', 'Angry', 'Sorrow', 'Surprised', 'Blink', 'Blink_L', 'Blink_R', 'A', 'I', 'U', 'E', 'O'];

const initExpression = () => {
  if (!faceMesh || !faceIndex) return;
  for (const k of EXPR_KEYS) if (k in faceIndex) EXPR[k] = k;
  // VRM 里 Joy=开心、Fun=活泼；老素材可能叫 Happy/Smile
  for (const k of Object.keys(faceIndex)) {
    if (/^(Happy|Smile)$/i.test(k) && !EXPR.Joy) EXPR.Joy = k;
  }
};

const setExpression = (name, value = 1) => {
  const key = EXPR[name] || (name in faceIndex ? name : null);
  if (!key) return false;
  exprTarget[key] = clamp(value, 0, 1);
  return true;
};

const clearExpression = () => { for (const k in exprTarget) exprTarget[k] = 0; };


// 每帧把 morph 值平滑推向目标值，避免表情硬切。
const updateExpression = (dt) => {
  if (!faceMesh || !faceIndex) return;
  const k = 1 - Math.pow(0.001, dt);   // 与帧率无关的指数逼近
  for (const name in exprTarget) {
    const idx = faceIndex[name];
    if (idx === undefined) continue;
    const cur = faceMesh.morphTargetInfluences[idx] || 0;
    const tgt = state.sleeping && name !== 'Blink' ? 0 : exprTarget[name];
    faceMesh.morphTargetInfluences[idx] = cur + (tgt - cur) * k;
  }
};

// 口型：随机在 A/I/U/E/O 之间切换，模拟说话时的嘴型变化。
const startMouth = () => { mouthPhase = { t: 0, next: 0.09, cur: 'A' }; };
const stopMouth = () => {
  mouthPhase = null;
  for (const v of ['A', 'I', 'U', 'E', 'O']) if (EXPR[v] || v in faceIndex) exprTarget[EXPR[v] || v] = 0;
};
const updateMouth = (dt) => {
  if (!mouthPhase) return;
  mouthPhase.t += dt;
  if (mouthPhase.t >= mouthPhase.next) {
    mouthPhase.t = 0;
    mouthPhase.next = 0.07 + Math.random() * 0.09;
    const vowels = ['A', 'I', 'U', 'E', 'O'].filter((v) => EXPR[v] || v in faceIndex);
    for (const v of vowels) exprTarget[EXPR[v] || v] = 0;
    if (vowels.length) {
      const pickV = vowels[Math.floor(Math.random() * vowels.length)];
      mouthPhase.cur = pickV;
      exprTarget[EXPR[pickV] || pickV] = 0.55 + Math.random() * 0.45;
    }
  }
};

let _mouthTimer = null;
const speakMouth = (ms = 2000) => {
  startMouth();
  if (_mouthTimer) clearTimeout(_mouthTimer);
  _mouthTimer = setTimeout(stopMouth, ms);
};

/* ---------- 自动眨眼 ---------- */
// 不眨眼的脸看起来像蜡像。这里做 2~5 秒的随机间隔，偶尔连眨两下。
// 眨眼直接写 morph，和 updateExpression 存在竞争：所以要放在
// updateExpression 之后执行，用独立的 blinkBlend 覆盖 Blink 通道。

let blinkNext = 1.2 + Math.random() * 2.5;
let blinkT = -1;          // -1 表示没在眨
let blinkQueue = 0;       // 连眨计数
let blinkBlend = 0;
const BLINK_DUR = 0.16;

const updateBlink = (dt) => {
  if (!faceMesh || !faceIndex) return;
  const key = EXPR.Blink || (faceIndex.Blink !== undefined ? 'Blink' : null);
  if (!key) return;
  blinkNext -= dt;
  if (blinkT < 0 && blinkNext <= 0) {
    blinkT = 0;
    blinkNext = 2.0 + Math.random() * 3.0;
    // 20% 概率连眨
    if (Math.random() < 0.2) blinkQueue = 1;
  }
  if (blinkT >= 0) {
    blinkT += dt;
    const p = blinkT / BLINK_DUR;
    // 0->1->0 的三角包络
    blinkBlend = p < 0.5 ? p * 2 : Math.max(0, (1 - p) * 2);
    if (blinkT >= BLINK_DUR) {
      blinkT = -1;
      blinkBlend = 0;
      if (blinkQueue > 0) { blinkQueue--; blinkNext = 0.09; }
    }
    const idx = faceIndex[key];
    if (idx !== undefined) {
      // 睡着时本来就该闭眼，别让眨眼把它打开
      const closedBase = state.sleeping ? 0.85 : 0;
      faceMesh.morphTargetInfluences[idx] = Math.max(closedBase, blinkBlend);
    }
  }
};



const nod = () => { if (!playAction('Nod')) bounce(0.8); };
const shake = () => { if (!playAction('Shake')) bounce(0.5); };
const wave = () => { if (!playAction('Wave')) bounce(1); };
const waveLeft = () => { if (!playAction('WaveLeft')) bounce(0.8); };
const thinkPose = () => { if (!playAction('Think')) setMood('thinking'); };
const happyPose = () => { playAction('Happy'); };

/* ---------- 头部看鼠标（带撤销，避免逐帧累积把头拧到背后） ---------- */

const _parentQ = new THREE.Quaternion();
const _yawQ = new THREE.Quaternion();
const _pitchQ = new THREE.Quaternion();
const _lookLp = new THREE.Quaternion();
let _appliedLook = null;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);

// 必须在 mixer.update() 之前调用。旧写法每帧把 headBone.quaternion 当作
// rest 再叠加 look：当某个 clip 没有 Head 通道时 mixer 不会覆盖该值，
// 头就会逐帧越转越歪，最终拧到背后（截图里那个怪头的主因）。
const undoLook = () => {
  if (_appliedLook && headBone) {
    headBone.quaternion.premultiply(_appliedLook.clone().invert());
    _appliedLook = null;
  }
};

const applyLook = () => {
  if (!headBone || !model || state.dragging) return;
  // 动作播放期间降低跟随强度，避免和动作自身的头部旋转叠加
  const busy = currentAction && currentAction !== baseAction ? 0.45 : 1;
  const influence = (state.sleeping ? 0.2 : 1) * busy;
  const yaw = clamp(state.look.x * 0.45 * LOOK_SIGN.yaw * influence, -0.26, 0.26);
  const pitch = clamp(state.look.y * 0.3 * LOOK_SIGN.pitch * influence, -0.16, 0.16);
  if (Math.abs(yaw) + Math.abs(pitch) < 0.001) return;
  headBone.parent.getWorldQuaternion(_parentQ);
  _yawQ.setFromAxisAngle(Y_AXIS, yaw);
  _pitchQ.setFromAxisAngle(X_AXIS, pitch);
  const worldRot = _yawQ.clone().multiply(_pitchQ);
  // 世界空间旋转 -> 父骨骼局部空间：parentQ^-1 * R * parentQ
  _lookLp.copy(_parentQ).invert().multiply(worldRot).multiply(_parentQ);
  headBone.quaternion.premultiply(_lookLp);
  _appliedLook = _lookLp.clone();
};

/* ---------- 渲染循环 ---------- */

/* ---------- 取景自适应 ---------- */
// 站姿高 1.56m、坐姿只有约 1.06m。相机若固定按站姿取景，坐下后角色
// 会缩到画面下半部、头顶空出一大块。这里按当前姿态平滑调整相机的
// target 高度和距离，让两种姿态都居中且撑满画面。

const updateFraming = (dt) => {
  if (!headBone) return;
  const want = sitting ? SIT_TOP : STAND_TOP;
  // 与帧率无关的指数逼近，约 0.35s 收敛完成
  const k = 1 - Math.pow(0.002, dt);
  if (Math.abs(frameTop - want) < 0.0005) { frameTop = want; return; }
  frameTop += (want - frameTop) * k;

  const baseTargetY = compactLayout ? 0.82 : 0.80;
  const baseDist = compactLayout ? 3.46 : 3.02;
  // 目标点上移到新的包围盒中心，距离按高度比例缩放
  const targetY = baseTargetY * (frameTop / STAND_TOP);
  const dist = baseDist * (frameTop / STAND_TOP) * 1.02;

  controls.target.y += (targetY - controls.target.y) * k;
  const dir = camera.position.clone().sub(controls.target).normalize();
  const curDist = camera.position.distanceTo(controls.target);
  const newDist = curDist + (dist - curDist) * k;
  camera.position.copy(controls.target).addScaledVector(dir, newDist);
};

const render = () => {
  requestAnimationFrame(render);
  const dt = clock.getDelta();
  undoLook();
  if (mixer) {
    mixer.timeScale = state.sleeping ? 0.55 : 1;
    mixer.update(dt);
  }
  if (spinSpeed && !state.dragging) {
    root.rotation.y += spinSpeed * dt;
  } else {
    root.rotation.y *= 0.94;
  }
  applyLook();
  updateMouth(dt);
  updateExpression(dt);
  updateBlink(dt);
  updateFraming(dt);
  controls.update();
  if (renderer) renderer.render(scene, camera);
};
Object.assign(poses, { wave, waveLeft, shake, nod, thinkPose, happyPose, speakMouth, playAction, setExpression, clearExpression, resolveClip, resize });
render();
} catch (error) {
  console.warn('3D 场景初始化失败，聊天和设置仍然可用：', error && error.message);
  if (loadTip) loadTip.textContent = '3D 场景不可用，聊天不受影响';
}

function applyMoodFace(mood) {
  if (!faceMesh) return;
  pose('clearExpression');
  const map = {
    happy: { Joy: 0.85 },
    shy: { Joy: 0.5, Fun: 0.3 },
    curious: { Surprised: 0.35 },
    thinking: { Sorrow: 0.15 },
    speaking: { Joy: 0.55 },
    annoyed: { Angry: 0.6 },
    sleepy: { Blink: 0.85 },
    idle: {},
  };
  const preset = map[mood] || map.idle;
  for (const k in preset) pose('setExpression', k, preset[k]);
}

/* ---------- 互动反馈 ---------- */
// 三维场景初始化失败时，这些动作函数根本不存在。
// 聊天和设置不能因此一起死掉，所以统一从这里走，缺了就跳过。
const pose = (name, ...args) => {
  const fn = poses[name];
  if (typeof fn === 'function') fn(...args);
};


const HELLO_LINES = ['我在。今天想先做哪一件事？', '嗨，我一直在这。', '你来了，我等你好久了。'];
const PAT_LINES = ['唔……被摸头了。', '再摸一下，就一下。', '谢谢你，今天也辛苦了。'];
const POKE_LINES = ['诶？你戳我。', '我在呢，随时可以开始。', '轻一点，会痒的。', '这样戳我，是想聊天吗？'];
const SHY_LINES = ['别一直看着我啦……', '是不是有点太近了？', '我、我有点不好意思。'];
const DIZZY_LINES = ['晕啦，别转这么快。', '慢一点，我跟不上你了。'];
const AMBIENT_LINES = ['要不要把那个想法写下来？', '我在这里，随时可以开始。', '安静一会儿也挺好的。'];
const WAKE_LINES = ['我没睡，只是在想事情。', '嗯？你回来了。'];

const pick = (list) => list[Math.floor(Math.random() * list.length)];

const logEvent = (name, extra = {}) => {
  fetch('/api/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: name, mood: state.mood, bond: state.bond, ...extra })
  }).catch(() => {});
};

const greet = () => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  setMood('happy', 2400);
  pose('wave');
  showBubble(state.bond >= 80 ? '你好啊，今天也一起加油吧。' : '你好啊！我在这里。');
  updateBond(2);
  add('她抬起手朝你挥了挥。', 'log');
  logEvent('assistant_greet');
};

const handTouch = (side) => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  setMood('happy', 2400);
  pose(side === 'left' ? 'waveLeft' : 'wave');
  const lines = side === 'left'
    ? ['这只手也要打招呼吗？', '左手也举起来了。']
    : ['你好啊！是要握手吗？', '嗨，我在这里。', '你好啊，很高兴见到你。'];
  showBubble(pick(lines));
  updateBond(3);
  add(`你碰到了她的${side === 'left' ? '左' : '右'}手，她抬手回应。`, 'log');
  logEvent('assistant_hand_touch', { side });
};

const pat = () => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  setMood('shy', 2600);
  pose('playAction', 'Pat') || pose('nod');
  showBubble(pick(PAT_LINES));
  updateBond(4);
  add('她被摸头了，看起来有点高兴。', 'log');
  logEvent('assistant_pat');
};

const poke = () => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  const familiar = state.bond >= 120;
  setMood(familiar ? 'shy' : 'happy', 2200);
  bounce(0.8);
  showBubble(familiar ? pick(SHY_LINES) : pick(POKE_LINES));
  updateBond(2);
  logEvent('assistant_click');
};

const rest = () => {
  state.sleeping = true;
  setMood('sleepy');
  showBubble('那我先安静一会儿，你叫我一声就好。', 3200);
  add('她闭上眼睛，进入待机。', 'log');
  logEvent('assistant_rest');
};

/* ---------- 笑一个 / 坐下 ---------- */

const smile = () => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  setMood('happy', 3200);
  pose('setExpression', 'Joy', 1);
  pose('setExpression', 'Fun', 0.45);
  pose('playAction', 'IdleBreath');
  showBubble(pick(['嗯，这样笑可以吗？', '嘿——被你看到啦。', '开心的时候就想笑。']));
  updateBond(3);
  add('她弯起眼睛笑了一下。', 'log');
  logEvent('assistant_smile');
};

// 坐姿是循环动作，不是一次性动作：进坐姿后一直保持，再点一次站起来。
const toggleSit = () => {
  if (state.busy) return;
  state.lastActive = Date.now();
  pose('wakeUp');
  const key = poses.resolveClip ? poses.resolveClip('Sit') : null;
  if (!key) {
    setMood('annoyed', 1600);
    showBubble('这个模型还没有坐下的动作。');
    return;
  }
  if (sitting) {
    sitting = false;
    const idle = baseAction;
    if (idle) {
      if (currentAction && currentAction !== idle) currentAction.fadeOut(0.35);
      idle.reset().fadeIn(0.35).play();
      currentAction = idle;
    }
    setMood('idle');
    showBubble('站起来了。');
    add('她重新站了起来。', 'log');
  } else {
    sitting = true;
    const act = mixer.clipAction(clips[key]);
    act.setLoop(THREE.LoopRepeat);
    if (currentAction && currentAction !== act) currentAction.fadeOut(0.35);
    act.reset().fadeIn(0.35).play();
    currentAction = act;
    setMood('happy', 3000);
    showBubble(pick(['那我在你旁边坐一会儿。', '坐着聊也挺好的。', '这样舒服多了。']));
    add('她坐下来，安静地待在你旁边。', 'log');
  }
  logEvent('assistant_sit', { sitting });
};

const wakeUp = () => {
  if (!state.sleeping) return;
  state.sleeping = false;
  setMood('curious', 1600);
  showBubble(pick(WAKE_LINES));
};

poses.wakeUp = wakeUp;


/* ---------- 命中检测: 点击手 vs 点击身体 ---------- */

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

const pickModel = (clientX, clientY) => {
  if (!model || !skeletonMeshes.length) return null;
  const rect = viewport.getBoundingClientRect();
  ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(skeletonMeshes, false);
  if (!hits.length) return null;
  return model.worldToLocal(hits[0].point.clone());
};

const _handProj = new THREE.Vector3();
const handScreen = () => {
  const rect = viewport.getBoundingClientRect();
  const out = [];
  for (const [side, bone] of [['left', leftHandBone], ['right', rightHandBone]]) {
    if (!bone) continue;
    bone.getWorldPosition(_handProj);
    _handProj.project(camera);
    out.push({ side,
      x: rect.left + (_handProj.x + 1) * 0.5 * rect.width,
      y: rect.top + (1 - _handProj.y) * 0.5 * rect.height });
  }
  return out;
};
const handAt = (clientX, clientY) => {
  // 只看手骨骼的屏幕投影距离：不用射线命中做前置判断，
  // 否则待机手臂微摆会让"点手"时灵时不灵。完全不依赖 3D 单位。
  const rect = viewport.getBoundingClientRect();
  let best = null, bestD = rect.height * 0.07;
  for (const h of handScreen()) {
    const d = Math.hypot(clientX - h.x, clientY - h.y);
    if (d < bestD) { bestD = d; best = h.side; }
  }
  return best;
};

const hintAt = (clientX, clientY) => {
  const now = performance.now();
  if (now - state.hintAt < 90) return;
  state.hintAt = now;
  const side = handAt(clientX, clientY);
  if (!side) { hitHint.classList.remove('show'); return; }
  hitHint.textContent = '点一下手 → 打招呼';
  const rect = viewport.getBoundingClientRect();
  hitHint.style.left = `${clientX - rect.left}px`;
  hitHint.style.top = `${clientY - rect.top}px`;
  hitHint.classList.add('show');
};

/* ---------- 鼠标与拖拽 ---------- */

stage.addEventListener('pointermove', (event) => {
  state.lastActive = Math.max(state.lastActive, 0);
  if (state.mood === 'idle' && Math.random() < 0.01) setMood('curious', 1200);
  const rect = viewport.getBoundingClientRect();
  state.pointer = { x: event.clientX, y: event.clientY };
  state.look.x = Math.max(-.5, Math.min(.5, (event.clientX - rect.left) / rect.width - .5));
  state.look.y = Math.max(-.5, Math.min(.5, (event.clientY - rect.top) / rect.height - .5));
  hintAt(event.clientX, event.clientY);
});

stage.addEventListener('pointerleave', () => {
  hitHint.classList.remove('show');
  state.look.x *= 0.5; state.look.y *= 0.5;
});

if (renderer) renderer.domElement.addEventListener('pointerdown', (event) => {
  state.dragging = true;
  state.dragMoved = false;
  state.lastActive = Date.now();
  state.dragStartAzimuth = controls.getAzimuthalAngle();
});

const endDrag = () => {
  if (!state.dragging) return;
  state.dragging = false;
  if (state.dragStartAzimuth !== null) {
    let delta = Math.abs(controls.getAzimuthalAngle() - state.dragStartAzimuth);
    if (delta > Math.PI) delta = Math.PI * 2 - delta;
    if (delta > 1.6) {
      setMood('annoyed', 1800);
      pose('shake');
      showBubble(pick(DIZZY_LINES));
      state.dragMoved = true;
    } else if (delta > 0.07) {
      state.dragMoved = true;
    }
  }
  state.dragStartAzimuth = null;
};

window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);

if (renderer) renderer.domElement.addEventListener('click', (event) => {
  if (state.dragMoved) { state.dragMoved = false; return; }
  const side = handAt(event.clientX, event.clientY);
  if (side) handTouch(side);
  else poke();
});

if (renderer) renderer.domElement.addEventListener('dblclick', () => { if (!state.busy) greet(); });

/* ---------- 空闲与自主动作 ---------- */

setInterval(() => {
  const idleFor = Date.now() - state.lastActive;
  if (state.busy) return;
  if (idleFor > 120000 && !state.sleeping) {
    state.sleeping = true;
    setMood('sleepy');
    showBubble('等太久了，我先眯一会儿。', 3000);
  }
}, 5000);

setInterval(() => {
  if (state.busy || state.sleeping || state.dragging) return;
  if (Date.now() - state.lastActive < 15000) return;
  setMood('curious', 1800);
  showBubble(pick(AMBIENT_LINES), 3000);
  pose('happyPose');
}, 32000);

/* ---------- 聊天 ---------- */

// who 可以是 'assistant' / 'user' / 'log'。
// 'log' 是动作叙述（"她抬起手朝你挥了挥"），用竖线旁注样式，不和对话抢权重。

function setSpin(value) { spinSpeed = value; }
function markExplicitNormal(value) { explicitNormal = value; }
function readExplicitNormal() { return explicitNormal; }
const live = {
  faceMesh: () => faceMesh,
  faceIndex: () => faceIndex,
  clips: () => clips,
  currentAction: () => currentAction,
  model: () => model,
  skeletonMeshes: () => skeletonMeshes
};

export {
  THREE, scene, camera, viewport, stage, loadTip, statusEl,
  state, setMood, showBubble, updateBond,
  pose, poses, controls,
  faceMesh, faceIndex, clips, currentAction, model, skeletonMeshes,
  sitting, baseAction, mixer,
  handAt, handScreen, pickModel,
  greet, pat, smile, toggleSit, rest,
  COMPACT_MAX_WIDTH, applyCameraLayout,
  markExplicitNormal, readExplicitNormal, live, setSpin
};
