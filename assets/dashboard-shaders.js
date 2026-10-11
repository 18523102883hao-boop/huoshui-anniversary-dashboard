/* 第二皮肤动效：固定 shaders v4.0.4，本地资源；故障时使用 CSS 后备。 */
const SOURCE = './shaders-v4.0.4.bundle.js';
const VARIANTS = [
  {key:'tide',name:'蓝色水光',type:'FlowingGradient',props:{
    colorA:'#071629',colorB:'#154d89',colorC:'#2176a9',colorD:'#443773',
    speed:0.14,distortion:0.18,seed:3}},
  {key:'aurora',name:'青紫极光',type:'Aurora',props:{
    colorA:'#60379e',colorB:'#3bb5d5',colorC:'#174d97',
    curtainCount:2,intensity:24,speed:0.34,waviness:28,rayDensity:9,height:92,seed:7}},
  {key:'gold',name:'暖金流光',type:'FlowingGradient',props:{
    colorA:'#10182c',colorB:'#765038',colorC:'#1d688e',colorD:'#4d3678',
    speed:0.11,distortion:0.16,seed:11}},
  {key:'violet',name:'紫蓝光幕',type:'Aurora',props:{
    colorA:'#7039b4',colorB:'#347cce',colorC:'#2a275e',
    curtainCount:2,intensity:22,speed:0.26,waviness:36,rayDensity:8,height:105,seed:17}}
];
const stage = document.getElementById('stage');
const popup = document.getElementById('pop');
const canvas = document.createElement('canvas');
canvas.className = 'reference-shader';
canvas.setAttribute('aria-hidden','true');
stage.prepend(canvas);
const celebrationLayer = document.createElement('div');
celebrationLayer.className = 'reference-celebration';
celebrationLayer.setAttribute('aria-hidden','true');
popup.prepend(celebrationLayer);

let active = false;
let index = -1;
let shader = null;
let modulePromise = null;
let generation = 0;
let state = 'idle';
let previousCelebration = -1;
const celebrationModes = ['rings','ribbons','halo'];
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

function stop() {
  generation++;
  canvas.classList.remove('ready');
  if (shader) { shader.destroy(); shader = null; }
  state = 'idle';

}
async function start(indexToPlay) {
  stop();
  const variant = VARIANTS[indexToPlay];
  document.body.dataset.motionVariant = variant.key;
  canvas.dataset.variant = variant.key;
  if (!active || document.hidden || reduceMotion.matches || !navigator.gpu) {
    state = 'css'; return;
  }
  const mine = generation;
  state = 'loading';
  let ready = false;
  let timedOut = false;
  let timeout;
  try {
    modulePromise ||= import(SOURCE);
    const {createShader} = await modulePromise;
    if (mine !== generation || !active) return;
    timeout = setTimeout(() => {
      if (mine !== generation || ready) return;
      timedOut = true;
      stop();
      state = 'css';
    },5000);
    const created = await createShader(canvas,{components:[{
      type:variant.type,id:'ambient',props:variant.props
    }]},{
      disableTelemetry:true,
      onReady:() => {
        if (mine !== generation || timedOut) return;
        ready = true;
        canvas.classList.add('ready');
        state = 'webgpu';
      },
      onError:() => {
        if (mine !== generation) return;
        canvas.classList.remove('ready');
        state = 'css';
      }
    });
    clearTimeout(timeout);
    if (mine !== generation || timedOut || !active) { created.destroy(); return; }
    shader = created;
    if (popup.classList.contains('show') || document.hidden) shader.pause();
  } catch (error) {
    clearTimeout(timeout);
    if (mine !== generation) return;
    canvas.classList.remove('ready');
    state = 'css';
    console.info('[参考皮肤] Shader 使用 CSS 后备效果：',error);
  }
}
function chooseNext() {
  if (!active || popup.classList.contains('show')) return Promise.resolve();
  let next = Math.floor(Math.random() * (VARIANTS.length - 1));
  if (index >= 0 && next >= index) next++;
  index = next;
  return start(index);
}
function onSkin(next) {
  active = next === 'modern';
  if (!active) { stop(); return Promise.resolve(); }
  return chooseNext();
}
const popupObserver = new MutationObserver(() => {
  if (!popup.classList.contains('show') && celebrationModes.some(name => popup.classList.contains('motion-' + name))) {
    popup.classList.remove('motion-rings','motion-ribbons','motion-halo');
  }
  if (!shader) return;
  if (popup.classList.contains('show') || document.hidden) shader.pause();
  else if (active) shader.resume();
});
popupObserver.observe(popup,{attributes:true,attributeFilter:['class']});
new MutationObserver(() => {
  if (!active || !popup.classList.contains('show')) return;
  let next = Math.floor(Math.random() * (celebrationModes.length - 1));
  if (previousCelebration >= 0 && next >= previousCelebration) next++;
  previousCelebration = next;
  popup.classList.remove('motion-rings','motion-ribbons','motion-halo');
  popup.classList.add('motion-' + celebrationModes[next]);
}).observe(document.getElementById('popAmt'),{childList:true,subtree:true});
document.addEventListener('visibilitychange',() => {
  if (!active) return;
  if (document.hidden) shader?.pause();
  else if (shader) shader.resume();
  else if (index >= 0 && state === 'css') start(index);
});
reduceMotion.addEventListener('change',() => {
  if (!active || index < 0) return;
  if (reduceMotion.matches) {stop();state='css';}
  else start(index);
});
const rotationTimer = setInterval(() => {
  if (active && !document.hidden && !popup.classList.contains('show')) chooseNext();
},4*60*1000);
window.addEventListener('pagehide',() => {clearInterval(rotationTimer);popupObserver.disconnect();stop();});
window.DASHBOARD_SHADERS = {
  onSkin, next:chooseNext,
  setVariant(key) {
    const next = VARIANTS.findIndex(v => v.key === key);
    if (!active || next < 0) return Promise.resolve();
    index = next;
    return start(index);
  },
  getStatus:() => ({skin:active?'modern':'legacy',variant:VARIANTS[index]?.key||null,
    name:VARIANTS[index]?.name||null,state,ready:canvas.classList.contains('ready'),
    canvas:[canvas.width,canvas.height],celebration:celebrationModes[previousCelebration]||null,
    source:SOURCE})
};
onSkin(window.DASHBOARD_SKINS.getSkin());
