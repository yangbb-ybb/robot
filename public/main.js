import {
  THREE, scene, camera, viewport,
  pose, poses, live,
  handAt, handScreen, pickModel, smile, toggleSit
} from './modules/stage/stage.js';
import './modules/settings/settings.js';
import { bindChat, restoreMemory } from './modules/chat/chat.js';
import { bindWindow } from './modules/chat/window.js';

bindWindow();
bindChat();
restoreMemory();

window.__assistantBooted = true;
window.__assistantDebug = {
  clips: () => Object.keys(live.clips()),
  playing: () => (live.currentAction() ? live.currentAction().getClip().name : null),
  playAction: (name) => pose('playAction', name),
  resolveClip: (name) => (poses.resolveClip ? poses.resolveClip(name) : null),
  expressions: () => (live.faceMesh() ? Object.keys(live.faceIndex()) : []),
  faceValues: () => {
    const mesh = live.faceMesh();
    const index = live.faceIndex();
    if (!mesh) return {};
    const out = {};
    for (const k in index) {
      const v = mesh.morphTargetInfluences[index[k]];
      if (v > 0.001) out[k] = Number(v.toFixed(3));
    }
    return out;
  },
  setExpression: (name, v) => pose('setExpression', name, v),
  smile: () => smile(), sit: () => toggleSit(),
  speakMouth: (ms) => pose('speakMouth', ms),
  handAt: (x, y) => handAt(x, y), handScreen: () => handScreen(),
  pickModel: (x, y) => pickModel(x, y),
  viewportRect: () => { const r = viewport.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; },
  scene: () => scene, camera: () => camera, model: () => live.model(),
  skeletonMeshes: () => live.skeletonMeshes(), THREE,
};
