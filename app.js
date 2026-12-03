const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[ch]);
const id = () => crypto.randomUUID();
const types = ['角色', '场景', '道具'];
const VIDEO_SECONDS=5;
const videoLengths=Array.from({length:12},(_,i)=>i+4);
const defaultVideoSize='768p';
const sizes = ['480p', '768p', '1080p', '2k'];
const tabs = [
  ['overview','总览','⌂'], ['assembly','定稿','◫'], ['assets','资产','◇'], ['episodes','剧集','▥'],
  ['cover','封面','▧'], ['stats','统计','▥']
];
const compactLayout=window.matchMedia('(max-width: 760px)');
let drawer=null, libraryItems=[], libraryQuery='', libraryKind='', libraryScope='', libraryError='';
let libraryRun=0, libraryTimer;
const sample = `第1集 雨夜借伞
场景：深夜的便利店。玻璃外下着大雨，林雨整理货架时发现一把灰色长伞。
林雨：这把伞是谁的？
店员拉开失物柜，转身去找登记簿。林雨注意到伞柄上扎着一张旧车票。她翻过车票，纸背有一行手写字，请把这把伞送回车站。她把车票压平，将长伞靠在门边。
第2集 车站失物
场景：次日清晨的车站。林雨带着灰色长伞走到站台。
老人：可以让我看看伞柄上的车票吗？
林雨把车票递过去，老人摸了摸已经褪色的印章。他想起来自己当年正是从这个站台出发。广播响起时，林雨把伞交给他，两人沿着长廊一起走进晨光。`;
let user, initialized, screen='home', theaterQuery='', shelf='all', stats=[], statsFilter='', grants=[], customers=[], projectShadow=new Map();
let projects = [], active, view = 'overview', episodeId, preview, quote, connected = false, busy = false;
let saving = Promise.resolve(), timer, dictation;
let shotFilter='all', scriptCollapsed=false, editShotId='', editAssetId='', finalShotId='', assetType='角色', assetQuery='';

const panelTitle={script:'剧本导入'};
$('#cancel-new-asset').onclick=()=>$('#new-asset-dialog').close();

function notify(message) {
  const node = $('#notice');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => { node.hidden = true; }, 6000);
}
function shotGenerationStatus(message, failed = false) {
  const node = $('#shot-generation-status');
  if (!node) return;
  node.hidden = false;
  node.classList.toggle('generation-error', failed);
  node.textContent = message;
}
async function api(path, body, requestId, maxToken) {
  const response = await fetch(path, body === undefined ? {} : {
    method:'POST', headers:{'Content-Type':'application/json', ...(requestId ? {'Idempotency-Key':requestId} : {}), ...(active&&path.startsWith('/api/hao/')?{'X-Project-Id':active.id}:{}), ...(maxToken!==undefined?{'X-Max-Token':String(maxToken)}:{})},
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || '请求失败');
  return data;
}
function save() {
  const snapshot=structuredClone(projects.filter(p=>p.access!=='viewer' && projectShadow.get(p.id)!==JSON.stringify(p)));
  if (!snapshot.length) return saving;
  const operation=saving.then(()=>api('/api/projects',snapshot)).then(result=>{
    for(const item of snapshot) projectShadow.set(item.id,JSON.stringify(item));
    return result;
  });
  saving=operation.catch(error=>notify(error.message));
  return operation;
}
function split(text, prefix = '') {
  const sections = [];
  const standard = /^\s*第\s*([0-9０-９零〇一二三四五六七八九十百千万两]+)\s*集(.*)$/;
  const matchHeading = line => {
    const candidate=line.trim();
    if (!prefix) return standard.exec(candidate);
    if (!candidate.startsWith(prefix)) return null;
    return /^(\s*[0-9０-９]+)(?=$|[\s:：、.\-—])/.exec(candidate.slice(prefix.length));
  };
  for (const line of text.replace(/\r/g,'').split('\n')) {
    const found = matchHeading(line);
    if (found) sections.push({title:line.trim(), number:found[1].trim().normalize('NFKC').replace(/^0+(?=\d)/,''), lines:[]});
    else if (sections.length) sections.at(-1).lines.push(line);
    else if (line.trim()) return {error:'首集标题前有未归属正文。请将前言移入相应剧集。'};
  }
  if (!sections.length) return {error:prefix?'未找到该前缀。请检查集号行，例如 # EP001 标题。':'请使用「第1集 标题」，或设置前缀来识别 EP001 等编号。'};
  return {episodes:sections.map(({title,number,lines}) => {
    const text = lines.join('\n').trim();
    const count = Array.from(text.replace(/\s/g,'')).length;
    const duplicate = sections.filter(section => section.number === number).length > 1;
    return {title, text, count, issue:duplicate ? '集号重复' : count < 100 || count > 6000 ? '正文需 100–6,000 字' : ''};
  })};
}
function selectedEpisode() {
  return active?.episodes.find(item => item.id === episodeId) || active?.episodes[0];
}
function drawerContent() {
  if (!drawer || drawer==='stats' || drawer==='cover') return '';
  if (drawer==='projects') return `<button class="primary new-project" data-action="new">＋ 新建项目</button>
    <div class="project-list">${projects.map(p=>`<button class="project ${p===active?'active':''}" data-project="${esc(p.id)}"><span>${esc(p.title)}</span><small>${p.episodes.length} 集 · ${esc(p.ratio)}</small></button>`).join('')}</div>`;
  if (!active || drawer==='library') return `<div class="drawer-list"><button class="${libraryScope?'':'active'}" data-library-scope="all">全部项目</button>
    ${active?`<button class="${libraryScope?'active':''}" data-library-scope="active">当前项目</button>`:''}</div>`;
  if (drawer==='assets') return `<div class="drawer-list">${types.map(t=>`<button data-asset-section="${t}">${t}<span>${active.assets.filter(a=>a.type===t).length}</span></button>`).join('')}</div>`;
  if (drawer==='script') return `<div class="drawer-list"><button data-script-file>${esc(active.filename || '选择剧本文件')}</button></div>`;
  return `<div class="drawer-list">${active.episodes.map(e=>`<button class="${e===selectedEpisode()?'active':''}" data-episode="${esc(e.id)}">${esc(e.title)}</button>`).join('') || '<p class="hint">还没有分集</p>'}</div>`;
}
const toolsList=[['AI 工作台','图片与视频创作','◫'],['字幕擦除','批量擦除视频字幕','▤'],['视频理解','从视频整理剧本','▷'],['视频翻译','多语言视频翻译','译'],['AI 工具箱','文本推理','◇'],['视频超分','提高视频分辨率','↑']];
const editable=()=>active && active.access!=='viewer' && !active.trashed;
const owner=()=>active && active.access!=='viewer' && active.access!=='editor';
const fmt=value=>Number(value).toLocaleString('zh-CN');
const money=value=>'¥'+(Number(value)/100).toFixed(2);
function render() {
  if (!user) return;
  stopDictation(); hideAssetPreview();
  $('#login-page').hidden=true;
  $('.layout').hidden=false;
  $('#connection').textContent=connected?'浩量 API 已连接':'本地模式';
  $('#connection').classList.toggle('online',connected);
  $('#setup').hidden=user.role!=='admin';
  $('#logout').hidden=false;
  $('#current-user').textContent=user.name+' · '+(user.role==='admin'?'管理员':'客户');
  const inside=screen==='project' && active;
  $('.layout').classList.toggle('global-mode',!inside);
  $('.layout').classList.toggle('theater-mode',Boolean(inside&&view==='overview'));
  $('.layout').classList.toggle('drawer-closed',!drawer || !inside);
  $('#drawer').hidden=!drawer || !inside;
  $('#drawer-title').textContent=tabs.find(t=>t[0]===drawer)?.[1] || '';
  $('#drawer-body').innerHTML=inside?drawerContent():'';
  $('#rail').innerHTML=inside?`<button data-screen="theater"><span aria-hidden="true">‹</span>回剧场</button>`+
    tabs.map(([key,label,icon])=>`<button class="${view===key?'active':''}" data-tab="${key}" aria-expanded="${drawer===key}"><span aria-hidden="true">${icon}</span>${label}</button>`).join(''):
    [['home','首页','⌂'],['theater','大帅剧场','▦'],['tools','工具中心','◇'],['library','本地素材库','▣'],
      ...(user.role==='admin'?[['accounts','账号与额度','◎']]:[])].map(([key,label,icon])=>`<button class="${screen===key?'active':''}" data-screen="${key}"><span aria-hidden="true">${icon}</span>${label}</button>`).join('');
  if (!inside) {
    $('#main').innerHTML=({home:homeView,theater:theaterView,tools:toolsView,library:libraryView,accounts:accountsView}[screen]||homeView)();
    return;
  }
  const breadcrumb=`<div class="context"><button class="crumb" data-screen="theater">大帅剧场</button><span aria-hidden="true">/</span><span>${esc((tabs.find(t=>t[0]===view)?.[1] || panelTitle[view]))}</span></div>
    <div class="pagehead"><h1>${esc(active.title)}</h1><div class="row"><span class="pill">${esc(active.ratio)} · ${active.episodes.length} 集</span>${owner()?`${user.role==='admin'?'<button data-action="collaborators">协作者</button>':''}<button data-action="trash-project">${active.trashed?'恢复项目':'移到回收站'}</button>`:''}</div></div>`;
  $('#main').innerHTML=breadcrumb+({overview:overviewView,script:scriptView,episodes:episodesView,assets:assetsView,
    assembly:assemblyView,cover:coverView,stats:statsView}[view])();
  if (!editable()) {
    $('#main').querySelectorAll('textarea,input,select,form button,button[data-action],button[data-image-asset],button[data-bind]').forEach(control=>{
      if (!['collaborators','trash-project','refresh-stats','export-episode','export-preview','batch-final'].includes(control.dataset.action)) control.disabled=true;
    });
  }
}
function go(screenName, project, tab='overview') {
  screen=screenName;
  active=project;
  view=tab;
  drawer=null; quote=null; preview=null; episodeId=null; editShotId=''; editAssetId=''; finalShotId=''; shotFilter='all';scriptCollapsed=false;assetType='角色';assetQuery='';
  if(screenName==='library') {libraryScope='';libraryItems=[];}
  render();
  if(screenName==='library') loadLibrary();
  if(screenName==='accounts') loadCustomers();
}
function projectCards(items) {
  if(!items.length) return '<p class="hint">没有匹配的项目。</p>';
  return `<div class="project-grid">${items.map(p=>`<button class="project-tile" data-project="${esc(p.id)}">
    <span class="project-art">${p.coverTaskId?`<img alt="" src="/api/media/${esc(p.coverTaskId)}">`:'<span aria-hidden="true">▶</span>'}</span>
    <strong>${esc(p.title)}</strong><small>${p.episodes.length} 集 · ${esc(p.ratio)}${p.access==='viewer'?' · 只读':''}</small></button>`).join('')}</div>`;
}
function homeView() {
  const items=projects.filter(p=>!p.trashed).sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).slice(0,4);
  return `<section class="studio-intro"><div><h1>大帅剧场</h1><p>导入剧本、设计角色和分镜，在一个项目内制作短剧。</p>
  <button class="primary" data-action="new">＋ 新建项目</button> <button data-screen="theater">查看全部项目</button></div>
  <div class="intro-process" aria-label="制作流程"><span>剧本</span><span>资产</span><span>分镜</span><span>成片</span></div></section>
  <section class="shelf"><h2>继续创作</h2>${projectCards(items)}</section>${toolsView(false)}`;
}
function theaterCards() {
  return projectCards(projects.filter(p=>
    (shelf==='trash'?p.trashed:!p.trashed) &&
    (shelf!=='mine'||p.ownerId===user.id||!p.ownerId&&user.role==='admin') &&
    (shelf!=='team'||p.ownerId&&p.ownerId!==user.id) &&
    p.title.toLocaleLowerCase().includes(theaterQuery.toLocaleLowerCase())));
}
function theaterView() {
  return `<div class="pagehead"><h1>大帅剧场</h1><button class="primary" data-action="new">＋ 新建项目</button></div>
  <div class="card theater-bar"><div class="segments">${[['all','全部'],['mine','我的'],['team','协作'],['trash','回收站']].map(([key,label])=>`<button class="${shelf===key?'active':''}" data-shelf="${key}">${label}</button>`).join('')}</div>
  <label>搜索项目<input id="theater-query" type="search" value="${esc(theaterQuery)}"></label></div><div id="theater-results">${theaterCards()}</div>`;
}
function toolsView(heading=true) {
  return `<section class="shelf">${heading?'<div class="pagehead"><h1>工具中心</h1></div>':'<h2>工具中心</h2>'}
    <div class="tools-grid">${toolsList.map(([name,subtitle,icon])=>`<article class="card tool-tile">
    <span class="tool-icon" aria-hidden="true">${icon}</span><div><h3>${name}</h3><small>${subtitle} · 待接入</small></div></article>`).join('')}</div></section>`;
}
function numberedEpisodes(episode) {
  return `<nav class="segments numbered-episodes" aria-label="切换剧集">${active.episodes.map((e,index)=>
    `<button class="${e===episode?'active':''}" aria-pressed="${e===episode}" data-episode="${esc(e.id)}" title="${esc(e.title)}">第${index+1}集</button>`).join('')}</nav>`;
}
function mediaSource(job) {
  return job.localMedia || '/api/hao/tasks/'+encodeURIComponent(job.taskId)+'/content';
}
function confirmedClip(shot) {
  return availableClips(shot).find(job=>job.id===shot.finalJobId);
}
function pendingShot(shot) {
  return active.jobs.some(job=>job.shotId===shot.id && ['submitting','pending','processing'].includes(job.state));
}
document.addEventListener('play',event=>{
  if(!event.target.matches?.('.storyboard-card video'))return;
  document.querySelectorAll('.storyboard-card video').forEach(video=>{
    if(video!==event.target)video.pause();
  });
},true);
function pauseStoryboard() {
  document.querySelectorAll('.storyboard-card video').forEach(video=>video.pause());
}
function updateShotCard(shot,index) {
  const card=document.getElementById('shot-card-'+shot.id);
  if(!card)return;
  // Preserve the video node when saving text or asset associations.
  const template=document.createElement('template');
  template.innerHTML=storyboardCard(shot,index);
  const replacement=template.content.firstElementChild;
  const oldVideo=card.querySelector('video'), newVideo=replacement.querySelector('video');
  if(oldVideo&&newVideo&&oldVideo.getAttribute('src')===newVideo.getAttribute('src'))newVideo.replaceWith(oldVideo);
  card.replaceWith(replacement);
}
function overviewView() {
  const episode=selectedEpisode();
  if(!episode) return '<section class="card"><h2>从剧本开始</h2><button data-tab="script" class="primary">导入剧本</button></section>';
  const version=finalScript(episode)||episode;
  const complete=episode.shots.filter(confirmedClip).length, ready=episode.shots.filter(shot=>availableClips(shot).some(job=>job.shotId===shot.id)).length;
  const filters=[['all','共',episode.shots.length],['pending','待生成',episode.shots.length-ready],['draft','未定稿',episode.shots.length-complete],['final','已定稿',complete]];
  const visible=episode.shots.map((shot,i)=>({shot,i})).filter(({shot})=>shotFilter==='all'||
     (shotFilter==='pending'?!availableClips(shot).some(job=>job.shotId===shot.id):shotFilter==='final'?Boolean(confirmedClip(shot)):!confirmedClip(shot)));
  const edit=episode.shots.find(shot=>shot.id===editShotId);
  return `<div class="theater-board">${numberedEpisodes(episode)}<div class="overview-grid ${scriptCollapsed?'story-collapsed':''}">
    <section class="story-pane">
      <div class="row spread"><h2>剧本</h2><button data-action="toggle-script" aria-expanded="${!scriptCollapsed}">${scriptCollapsed?'展开剧本':'收起剧本'}</button></div>
      ${scriptCollapsed?'':`<p class="hint">第${active.episodes.indexOf(episode)+1}集 · ${esc(version.title)}</p><div class="story-scroll">${esc(version.text)}</div>`}
    </section>
    <section class="shot-pane"><div class="row spread"><h2>分镜</h2><div class="row">
    ${editable()?'<button data-action="add-shot">＋ 添加镜头</button><label class="file">导入分镜<input type="file" id="storyboard-file" accept=".json"></label>':''}</div></div>
    <div class="segments shot-filters">${filters.map(([key,label,count])=>`<button data-shot-filter="${key}" class="${shotFilter===key?'active':''}">${label} ${count}</button>`).join('')}</div>
    <div class="storyboard-scroll">${visible.map(({shot,i})=>storyboardCard(shot,i)).join('') ||
      `<p class="hint">${episode.shots.length?'没有符合条件的镜头。':'这一集还没有分镜。'}</p>${editable()&&episode.final&&!episode.shots.length?'<button data-action="draft-shots">按剧本建立分镜草稿</button>':''}`}</div>
    </section></div></div>${edit?shotSheet(episode,edit):''}`;
}
function storyboardCard(shot,i) {
  const final=confirmedClip(shot);
  const candidate=final||availableClips(shot).find(job=>job.shotId===shot.id);
  const refs=active.assets.filter(asset=>shot.refs.includes(asset.id));
  const status=final?'已定稿':candidate?'待定稿':pendingShot(shot)?'生成中':'未生成';
  const title=shot.title||'镜头 '+(i+1);
  return `<article id="shot-card-${esc(shot.id)}" class="storyboard-card"><span class="shot-index">${i+1}</span><div class="shot-card-body">
    <div class="shot-content"><div class="shot-media">
      <button class="shot-placeholder ${candidate?'has-preview':''}" data-edit-shot="${esc(shot.id)}" aria-label="打开镜头 ${i+1} 制作：${esc(status)}">
        ${candidate?`<video aria-hidden="true" muted playsinline preload="metadata" src="${esc(mediaSource(candidate))}"></video>`:''}
        <span class="shot-play-symbol" aria-hidden="true">▷</span>${candidate?'':`<strong>${status}</strong>`}
      </button></div><div class="shot-details"><h3>${esc(title)}</h3>${shot.description?`<p>${esc(shot.description)}</p>`:''}</div></div>
    <div class="row shot-associations">${editable()?`<button data-pick-assets="${esc(shot.id)}" aria-label="为镜头 ${i+1} 添加资产">＋</button>`:''}
    ${refs.map(a=>`<button type="button" data-asset-preview="${esc(a.id)}" class="asset-chip ${a.type==='角色'?'person':a.type==='场景'?'location':'prop'}">${esc(a.name)}</button>`).join('')}</div>
  </div></article>`;
}
let assetPicker;
function pickerAssets() {
  const query=assetPicker.query.trim().toLocaleLowerCase();
  return active.assets.filter(asset=>asset.type===assetPicker.type &&
    [asset.name,asset.form,asset.description].some(value=>String(value||'').toLocaleLowerCase().includes(query)));
}
function renderAssetPicker() {
  const visible=pickerAssets();
  const form=$('#shot-assets-form');
  form.querySelector('.picker-tabs').innerHTML=types.map(type=>{
    const count=active.assets.filter(asset=>asset.type===type&&assetPicker.refs.has(asset.id)).length;
    return `<button type="button" class="${assetPicker.type===type?'active':''}" aria-pressed="${assetPicker.type===type}" data-picker-type="${type}">${type} <span>${count}</span></button>`;
  }).join('');
  form.querySelector('.picker-count').textContent='已选 '+visible.filter(asset=>assetPicker.refs.has(asset.id)).length+' / '+visible.length;
  form.querySelector('.picker-grid').innerHTML=visible.map(asset=>{
    const src=assetPreviewSource(asset);
    return `<label class="picker-card">
      <input type="checkbox" data-picker-asset value="${esc(asset.id)}" aria-label="${esc(asset.name)}" ${assetPicker.refs.has(asset.id)?'checked':''}>
      ${src?`<img src="${esc(src)}" alt="${esc(asset.name)}效果预览" loading="lazy">`:'<span class="picker-no-img">暂无效果图</span>'}
      <strong>${esc(asset.name)}${asset.form?`<small>${esc(asset.form)}</small>`:''}</strong></label>`;
  }).join('')||'<p class="hint">没有匹配的资产。</p>';
}
function openShotAssets(shot) {
  const dialog=$('#shot-assets-dialog');
  const form=dialog.querySelector('form');
  const episode=selectedEpisode();
  const index=episode.shots.indexOf(shot)+1;
  assetPicker={shotId:shot.id,type:types[0],query:'',refs:new Set(shot.refs)};
  form.innerHTML=`<header class="picker-head"><div><h2 id="shot-assets-title">匹配分镜资产</h2>
    <p class="hint">分镜 ${index} · ${esc(shot.title||'镜头 '+index)}</p></div><button type="button" data-close-picker aria-label="关闭">×</button></header>
    <nav class="picker-tabs segments" aria-label="资产类型"></nav>
    <div class="picker-toolbar"><input type="search" data-picker-search placeholder="搜索资产名称或形态" aria-label="搜索资产">
    <button type="button" data-picker-bulk="all">全选当前</button><button type="button" data-picker-bulk="clear">清空当前</button><span class="picker-count hint" role="status"></span></div>
    <div class="picker-grid"></div><footer class="row picker-footer"><button type="button" data-close-picker>取消</button><button class="primary">确认关联</button></footer>`;
  hideAssetPreview();
  renderAssetPicker();
  dialog.showModal();
}
const assetPickerForm=$('#shot-assets-form');
assetPickerForm.addEventListener('click',event=>{
  const button=event.target.closest('button');
  if(!button||!assetPicker||busy)return;
  if(button.hasAttribute('data-close-picker')){$('#shot-assets-dialog').close();return;}
  if(button.dataset.pickerType){
    assetPicker.type=button.dataset.pickerType;
    renderAssetPicker();
    assetPickerForm.querySelector('[aria-pressed="true"]')?.focus();
  }
  if(button.dataset.pickerBulk){
    const select=button.dataset.pickerBulk==='all';
    for(const asset of pickerAssets()) {
      if(select)assetPicker.refs.add(asset.id);else assetPicker.refs.delete(asset.id);
    }
    renderAssetPicker();
  }
});
assetPickerForm.addEventListener('input',event=>{
  if(!assetPicker||busy)return;
  if(event.target.matches('[data-picker-search]')) {
    assetPicker.query=event.target.value;
    renderAssetPicker();
  } else if(event.target.matches('[data-picker-asset]')) {
    const field=event.target;
    if(field.checked)assetPicker.refs.add(field.value);else assetPicker.refs.delete(field.value);
    const visible=pickerAssets();
    assetPickerForm.querySelector('.picker-count').textContent='已选 '+visible.filter(asset=>assetPicker.refs.has(asset.id)).length+' / '+visible.length;
    for(const button of assetPickerForm.querySelectorAll('[data-picker-type]')){
      button.querySelector('span').textContent=active.assets.filter(asset=>asset.type===button.dataset.pickerType&&assetPicker.refs.has(asset.id)).length;
    }
  }
});
$('#shot-assets-dialog').addEventListener('cancel',event=>{if(busy)event.preventDefault();});
assetPickerForm.onsubmit=async event=>{
  event.preventDefault();
  if(!editable()||busy||!assetPicker)return;
  const episode=selectedEpisode();
  const shot=episode?.shots.find(item=>item.id===assetPicker.shotId);
  if(!shot)return;
  const previous=shot.refs;
  shot.refs=[...assetPicker.refs];
  busy=true;
  const controls=[...assetPickerForm.querySelectorAll('button,input')];
  controls.forEach(control=>control.disabled=true);
  try {
    await save();
    $('#shot-assets-dialog').close();
    updateShotCard(shot,episode.shots.indexOf(shot));
    const tiles=$('[data-shot-reference-tiles]');
    if(tiles&&editShotId===shot.id)tiles.innerHTML=shotReferenceTiles(shot);
    notify('已保存关联资产。');
  } catch(error) {
    shot.refs=previous;
    notify(error.message);
  } finally {busy=false;controls.forEach(control=>control.disabled=false);}
};
function shotDraftCard(job) {
  const ready=job.state==='completed'&&job.taskId;
  const state=ready?'可播放':(['pending','processing'].includes(job.state)?'制作中':taskStateLabels[job.state]||'制作中');
  return `<article class="shot-draft" data-draft-job="${esc(job.id)}">
    ${ready?`<video controls preload="metadata" src="${esc(mediaSource(job))}"></video>`:''}
    <details class="shot-task-details"><summary class="shot-task-tile ${ready?'has-video':''}"><span>${ready?'任务详情':esc(state)}</span></summary>
      <div class="shot-task-meta"><strong>${esc(job.label)}</strong><span>${esc(state)}</span></div>
    </details>
    ${ready&&editable()?`<button data-confirm-shot="${esc(job.id)}">确认定稿</button>`:''}</article>`;
}
function shotSheet(episode,shot) {
  const current=confirmedClip(shot);
  const clips=availableClips(shot);
  const drafts=active.jobs.filter(job=>job!==current&&(job.shotId===shot.id||clips.includes(job)));
  return `<div class="sheet-backdrop shot-backdrop"><section class="shot-studio" role="dialog" aria-modal="true" aria-label="生成分镜">
    <header class="shot-studio-head row spread"><h2>生成分镜</h2><button data-action="close-sheet" aria-label="关闭分镜制作">关闭</button></header>
    <div class="shot-studio-split">
      <div class="shot-studio-config">${shotEditor(episode,shot,episode.shots.indexOf(shot))}</div>
      <div class="shot-studio-results">
        <p id="shot-generation-status" class="generation-status" role="status" hidden></p>
        ${generationQuoteView()}
        <details open class="card"><summary>定稿分镜</summary>
          ${current?`<video class="shot-result-player" controls preload="metadata" src="${esc(mediaSource(current))}"></video>
          ${editable()?'<button data-action="withdraw-shot">取消定稿</button>':''}`:'<div class="shot-result-empty">未定稿</div>'}
        </details>
        <details open class="card"><summary>草稿素材（${drafts.length}）</summary>
          ${drafts.length?`<div class="shot-drafts">${drafts.map(shotDraftCard).join('')}</div>`:
          '<p class="hint">生成完成后，草稿视频会显示在这里。</p>'}
        </details>
      </div>
    </div></section></div>`;
}
let refreshingDrafts=false;
async function refreshShotDrafts() {
  const project=active;
  const shotId=editShotId;
  const candidates=project?.jobs.filter(job=>job.shotId===shotId&&
    ['pending','processing','submitting','review_required'].includes(job.state));
  if (!shotId || busy || refreshingDrafts || !candidates?.length) return;
  refreshingDrafts=true;
  try {
    const record=(await api('/api/projects')).find(item=>item.id===project.id);
    if (!record || busy || active!==project || editShotId!==shotId) return;
    let changed=false;
    for (const job of candidates) {
      const remote=record.jobs.find(item=>item.id===job.id);
      if (!remote || remote.state===job.state && remote.taskId===job.taskId) continue;
      Object.assign(job,remote);
      changed=true;
      const card=$(`.shot-draft[data-draft-job="${CSS.escape(job.id)}"]`);
      if (!card) continue;
      const open=card.querySelector('details').open;
      card.outerHTML=shotDraftCard(job);
      $(`.shot-draft[data-draft-job="${CSS.escape(job.id)}"] details`).open=open;
    }
    const episode=selectedEpisode();
    const index=episode?.shots.findIndex(shot=>shot.id===shotId);
    if (changed && index>=0) updateShotCard(episode.shots[index],index);
  } catch {
    // Keep the last known status until the next background refresh.
  } finally {
    refreshingDrafts=false;
  }
}
setInterval(refreshShotDrafts,5000);
function coverView() {
  const images=active.jobs.filter(j=>j.assetTarget && j.state==='completed' && j.taskId);
  return `<section class="card"><h2>项目封面</h2>${active.coverTaskId?`<img class="result" alt="项目封面" src="/api/media/${esc(active.coverTaskId)}">`:'<p class="hint">从项目已保存的图片中选择封面。</p>'}
    <div class="row">${images.map(j=>`<button data-cover="${esc(j.taskId)}">${esc(j.label)}</button>`).join('')}</div></section>`;
}
function statsView() {
  const actual=stats.reduce((total,row)=>total+(row.consumed||0),0);
  const reserved=stats.reduce((total,row)=>total+(row.reserved||0),0);
  const missing=stats.filter(row=>row.state==='completed' && row.consumed==null).length;
  const subset=stats.filter(row=>!statsFilter|| (statsFilter==='image' ? row.operation?.startsWith('image'):!row.operation?.startsWith('image')));
  return `<section class="stats-grid"><div class="card"><small>实扣 Token</small><strong>${fmt(actual)}</strong></div>
    <div class="card"><small>折合人民币</small><strong>${money(actual)}</strong></div><div class="card"><small>预留 Token</small><strong>${fmt(reserved)}</strong></div></section>
    <section class="card"><div class="row spread"><h2>生成明细</h2><button data-action="refresh-stats">刷新统计</button></div>
    <p class="hint">按 10,000 Token = ¥100 折算。${missing?`有 ${missing} 笔旧任务缺少结算回执，暂未计入。`:''}</p>
    <div class="segments">${[['','全部'],['image','图片'],['video','视频']].map(([key,label])=>`<button data-stats-filter="${key}" class="${key===statsFilter?'active':''}">${label}</button>`).join('')}</div>
    <div class="table-scroll"><table><thead><tr><th>任务</th><th>状态</th><th>预留</th><th>实扣</th><th>费用</th></tr></thead><tbody>
    ${subset.map(row=>`<tr><td>${esc(row.label)}</td><td>${esc(({completed:'已完成',processing:'制作中',failed:'失败',submitting:'待核对',pending:'排队'})[row.state]||row.state)}</td><td>${fmt(row.reserved||0)}</td><td>${row.consumed==null?'待核对':fmt(row.consumed)}</td><td>${row.consumed==null?'—':money(row.consumed)}</td></tr>`).join('')}
    </tbody></table></div>${subset.length?'':'<p class="hint">暂无任务记录。</p>'}</section>`;
}
async function loadStats() {
  const project=active;
  const rows=await api('/api/projects/'+encodeURIComponent(project.id)+'/stats');
  if(active===project && screen==='project' && view==='stats'){stats=rows;render();}
}
function accountsView() {
  return `<div class="pagehead"><h1>账号与额度</h1></div><section class="card"><h2>新建客户账号</h2>
    <form id="client-form" class="row"><label>客户账号<input name="name" required maxlength="48"></label>
    <label>初始密码<input name="password" type="password" minlength="10" required autocomplete="new-password"></label>
    <label>分配额度（Token）<input name="quota" type="number" min="0" value="0" required></label><button class="primary">创建账号</button></form></section>
    <section class="card"><h2>客户额度</h2>${customers.filter(account=>account.role==='client').map(a=>`<form class="row account-row" data-client="${esc(a.id)}"><strong>${esc(a.name)}</strong>
      <span class="hint">实扣 ${fmt(a.consumed)} · 预留 ${fmt(a.reserved)}</span>
      <label>累计额度<input type="number" name="quota" min="0" value="${a.quota}" required></label><button>更新额度</button></form>`).join('')||'<p class="hint">暂无客户账号。</p>'}</section>`;
}
async function loadCustomers(){try{customers=await api('/api/users');if(screen==='accounts') render();}catch(e){notify(e.message);}}
async function manageCollaborators(){
  const project=active;
  grants=await api('/api/projects/'+project.id+'/grants');
  if(user.role==='admin') customers=await api('/api/users');
  const dialog=$('#grants-dialog');
  dialog.querySelector('form').innerHTML=`<h2>项目协作者</h2>
    ${grants.map(g=>`<p>${esc(g.name)} · ${g.access==='editor'?'可编辑':'仅查看'}</p>`).join('')||'<p class="hint">暂无协作者。</p>'}
    <label>客户账号<select name="userId" required><option value="">请选择</option>${customers.filter(a=>a.role==='client'&&a.id!==project.ownerId).map(a=>`<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></label>
    <label>项目权限<select name="access"><option value="viewer">仅查看</option><option value="editor">可编辑并生成</option><option value="">移除协作权限</option></select></label>
    <div class="row"><button type="button" data-action="close-grants">关闭</button><button class="primary">保存授权</button></div>`;
  dialog.showModal();
}
function libraryView() {
  return `<div class="pagehead"><h1>本地素材库</h1></div>
  <section class="card library-toolbar"><label>检索素材<input id="library-search" placeholder="按素材、项目或任务编号查找" value="${esc(libraryQuery)}"></label>
  <label>文件类型<select id="library-kind">${[['','全部'],['image','图片'],['video','视频']].map(([value,label])=>`<option value="${value}" ${value===libraryKind?'selected':''}>${label}</option>`).join('')}</select></label>
  <button data-action="refresh-library">刷新</button></section><div id="library-results">${libraryResults()}</div>`;
}
function libraryResults() {
  if (libraryError) return `<p class="card danger">${esc(libraryError)}</p>`;
  if (!libraryItems.length) return '<p class="card hint">这里会显示生成任务和归档完成的本地媒体。</p>';
  return `<div class="media-grid">${libraryItems.map(item=>`<article class="media-card">
  ${item.url?`<div class="media-preview">${item.mime.startsWith('video/')?`<video controls preload="none" src="${esc(item.url)}"></video>`:`<img loading="lazy" alt="${esc(item.label || '参考图')}" src="${esc(item.url)}">`}</div>`:''}
  <div class="media-body"><h3>${esc(item.label || item.task_id)}</h3><p class="hint">${esc(item.project_title || '生成任务')}</p>
  ${item.url?`<div class="row spread"><span class="pill">已保存本地 · ${(item.bytes/1000000).toFixed(2)} MB</span><a href="${esc(item.url)}?download=1" download>下载</a></div>`:
  `<p class="hint">${esc(item.error || ({completed:'等待归档',failed:'生成失败',pending:'排队中',review_required:'待核对'})[item.state] || '生成中')}</p>`}</div></article>`).join('')}</div>`;
}
async function loadLibrary() {
  const run=++libraryRun;
  const params=new URLSearchParams({q:libraryQuery,kind:libraryKind,project:libraryScope});
  try {
    const data=await api('/api/library?'+params);
    if (run!==libraryRun) return;
    libraryItems=data;
    libraryError='';
  } catch(error) {
    if (run!==libraryRun) return;
    libraryError=error.message;
  }
  const results=$('#library-results');
  if (results) {
    const html=libraryResults();
    if (results.dataset.rendered!==html) {
      results.innerHTML=html;
      results.dataset.rendered=html;
    }
  }
}
function scriptView() {
  const parsed = preview?.episodes;
  const blocked = active.episodes.length || !parsed || parsed.some(e=>e.issue);
  return `<div class="grid"><section class="card"><h2>整本剧本</h2><div class="row">
  <label class="file">导入 TXT / DOCX<input type="file" id="script-file" accept=".txt,.docx"></label>
  <button data-action="sample">载入两集样例</button></div>
  <label>当前处理版本${active.filename?' · '+esc(active.filename):''}<textarea id="script-text" class="script" placeholder="第1集 标题&#10;在这里粘贴剧本正文">${esc(active.script)}</textarea></label>
  <label>自定义集号前缀（可选）<input id="script-prefix" maxlength="40" value="${esc(active.prefix || '')}" placeholder="例如 # EP 或 Chapter"></label>
  ${active.sourceText!==undefined?'<button data-action="restore-import">恢复附件正文</button>':''}
  <button class="primary" data-action="parse">识别分集</button></section>
  <section class="card"><h2>分集预览</h2>${active.episodes.length ? '<p class="hint">已生成剧集。后续修订请在「剧集」中操作，保留现有分镜和资产引用。</p>' : ''}
  ${preview?.error ? `<p class="danger">${esc(preview.error)}</p>` : ''}
  ${parsed ? parsed.map(e=>`<div class="episode"><strong>${esc(e.title)}</strong><p class="hint">${e.count} 字 ${e.issue ? '· '+esc(e.issue) : ''}</p></div>`).join('') : '<p class="hint">识别后在这里检查集名及正文长度。</p>'}
  <button id="import-confirm" class="primary" data-action="import" ${blocked?'disabled':''}>创建剧集草稿</button></section></div>`;
}
function episodeNav(episode) {
  return `<div class="segments">${active.episodes.map(e=>`<button class="${e===episode?'active':''}" data-episode="${e.id}">${esc(e.title)}${e.final ? (e.finalVersion && (e.title!==e.finalVersion.title || e.text!==e.finalVersion.text) ? ' · 有待定稿修改' : ' · 已定稿') : ''}</button>`).join('')}</div>`;
}
function finalScript(episode) {
  return episode.finalVersion || (episode.final ? {title:episode.title,text:episode.text} : null);
}
function episodesView() {
  const episode = selectedEpisode();
  if (!episode) return '<section class="card"><h2>剧集</h2><p class="hint">请先导入剧本或添加单集。</p><button data-action="add-episode">添加单集</button></section>';
  return `<section class="card"><div class="row spread"><h2>剧集</h2><div class="row"><button data-tab="script">剧本导入</button><button data-action="add-episode">添加单集</button></div></div>${episodeNav(episode)}</section>
  <section class="card"><label>剧集标题<input id="episode-title" value="${esc(episode.title)}"></label>
  <label>正文<textarea id="episode-text" class="script">${esc(episode.text)}</textarea></label>
  ${finalScript(episode) ? `<details><summary>查看已定稿版本</summary><h3>${esc(finalScript(episode).title)}</h3><p class="final-text">${esc(finalScript(episode).text)}</p></details>` : ''}
  <div class="row"><button data-action="save-episode">保存草稿</button><button class="primary" data-action="finalize">保存并定稿</button></div></section>`;
}
function assetPreviewSource(asset) {
  const effect=effectJob(asset);
  return asset.uploadedTaskId?'/api/media/'+encodeURIComponent(asset.uploadedTaskId):effect?mediaSource(effect):'';
}
let assetHover, hoverTarget;
function hideAssetPreview() {assetHover?.remove();assetHover=null;hoverTarget=null;}
function showAssetPreview(chip) {
  if(hoverTarget===chip)return;
  const asset=active?.assets.find(item=>item.id===chip.dataset.assetPreview);
  if(!asset)return;
  hideAssetPreview();
  hoverTarget=chip;
  const box=document.createElement('div');
  box.className='asset-popover';
  box.setAttribute('role','tooltip');
  const src=assetPreviewSource(asset);
  box.innerHTML=`<strong>${esc(asset.name)}</strong>
    ${src?`<img src="${esc(src)}" alt="${esc(asset.name)}效果预览">`:'<div class="asset-popover-empty">暂无参考图</div>'}`;
  document.body.append(box);
  assetHover=box;
  const rect=chip.getBoundingClientRect();
  box.style.left=Math.max(8,Math.min(rect.left,innerWidth-box.offsetWidth-8))+'px';
  box.style.top=(rect.bottom+box.offsetHeight+12<=innerHeight?rect.bottom+8:Math.max(8,rect.top-box.offsetHeight-8))+'px';
}
for(const type of ['pointerover','focusin','click']){
  document.addEventListener(type,event=>{
    const chip=event.target.closest?.('[data-asset-preview]');
    if(chip)showAssetPreview(chip);
    else if(type==='click')hideAssetPreview();
  });
}
for(const type of ['pointerout','focusout']){
  document.addEventListener(type,event=>{
    if(hoverTarget?.contains(event.target)&&!hoverTarget.contains(event.relatedTarget))hideAssetPreview();
  });
}
document.addEventListener('scroll',hideAssetPreview,true);
window.addEventListener('resize',hideAssetPreview);
function effectJob(asset) {
  return active.jobs.find(j=>j.taskId===asset.referenceTaskId && j.state==='completed')
      || active.jobs.find(j=>j.assetTarget===asset.id && j.state==='completed' && j.taskId);
}
function drawAssetRows() {
  const filter=assetQuery.trim().toLocaleLowerCase();
  const matches=active.assets.filter(a=>a.type===assetType && (a.name+' '+(a.description||'')).toLocaleLowerCase().includes(filter));
  return matches.map(asset=>{
    const preview=assetPreviewSource(asset);
    const refs=active.episodes.flatMap((ep,i)=>ep.shots.some(shot=>shot.refs.includes(asset.id))?[i+1]:[]);
    return `<tr><td><button data-edit-asset="${esc(asset.id)}" class="asset-name">${esc(asset.name)}</button>
     <p class="hint">${asset.assetId?'参考图已绑定':preview?'参考图待绑定':'暂无参考图'}</p></td>
     <td><button data-edit-asset="${esc(asset.id)}" class="effect-thumb" aria-label="查看${esc(asset.name)}效果">${preview?`<img src="${esc(preview)}" alt="${esc(asset.name)}效果预览" loading="lazy">`:'<span>暂无图</span>'}</button></td>
     <td class="asset-text">${esc(asset.description||'—')}</td>
     <td class="asset-text">${esc(asset.prompt||'—')}</td><td>${refs.length?refs.map(number=>'第'+number+'集').join('、'):'—'}</td>
     <td><button data-edit-asset="${esc(asset.id)}">${editable()?'编辑 / 生成':'查看'}</button></td></tr>`;
  }).join('')||'<tr><td colspan="6" class="hint">没有匹配的资产。</td></tr>';
}
function assetsView() {
  const asset=active.assets.find(a=>a.id===editAssetId);
  return `<section class="card assets-panel"><div class="row spread"><div class="segments">
    ${types.map(t=>`<button data-asset-type="${t}" class="${assetType===t?'active':''}">${t} ${active.assets.filter(a=>a.type===t).length}</button>`).join('')}</div>
    <div class="row"><input type="search" aria-label="搜索资产" id="asset-query" value="${esc(assetQuery)}" placeholder="搜索资产">
    ${editable()?'<button data-action="add-asset" class="primary">＋ 新增资产</button>':''}</div></div>
    <div class="table-scroll"><table class="asset-table"><thead><tr><th>${assetType}名称</th><th>效果预览</th><th>设定</th><th>生成提示词</th><th>关联集数</th><th>操作</th></tr></thead>
    <tbody id="asset-rows">${drawAssetRows()}</tbody></table></div></section>${asset?assetSheet(asset):''}`;
}
function assetSheet(asset) {
  const versions=active.jobs.filter(j=>j.assetTarget===asset.id);
  return `<div class="sheet-backdrop" data-sheet-backdrop><section class="detail-sheet" role="dialog" aria-modal="true" aria-label="资产详情">
    <div class="row spread"><h2>${esc(asset.type)} · ${esc(asset.name)}</h2><button data-action="close-sheet" aria-label="关闭资产详情">关闭</button></div>
    <section class="card"><form id="asset-edit-form">
      <label>名称<input name="name" value="${esc(asset.name)}" maxlength="80" required ${editable()?'':'disabled'}></label>
      <label>设定<textarea name="description" maxlength="2000" ${editable()?'':'disabled'}>${esc(asset.description)}</textarea></label>
      <label>生成提示词<textarea name="prompt" maxlength="7000" ${editable()?'':'disabled'}>${esc(asset.prompt||'')}</textarea></label>
      ${editable()?'<button class="primary">保存设定</button>':''}</form>
      ${editable()?`<div class="row sheet-actions"><label class="file">上传参考图<input type="file" data-asset-file="${esc(asset.id)}" accept="image/png,image/jpeg,image/webp" ${connected?'':'disabled'}></label>
      <button data-image-asset="${esc(asset.id)}" ${connected?'':'disabled'}>生成参考图</button></div>`:''}
      ${asset.uploadedTaskId?`<img class="result" alt="当前上传参考图" src="/api/media/${esc(asset.uploadedTaskId)}">`:''}
    </section>${billingView(versions)}
    </section></div>`;
}
function shotReferenceTiles(shot) {
  return active.assets.filter(asset=>shot.refs.includes(asset.id)).map(asset=>{
    const src=assetPreviewSource(asset);
    return `<button type="button" class="shot-reference-tile" data-asset-preview="${esc(asset.id)}" title="${esc(asset.name)}"
      aria-label="${esc(asset.name)}${asset.assetId?'':'，缺可用参考图'}">${src?`<img src="${esc(src)}" alt="">`:'<span>暂无图</span>'}
      <strong>${esc(asset.name)}</strong></button>`;
  }).join('');
}
function shotEditor(episode,shot,i) {
  const previous=i>0?confirmedClip(episode.shots[i-1]):null;
  return `<section data-shot="${esc(shot.id)}">
    <div class="card shot-params"><label>分镜 ${i+1}<input data-field="title" value="${esc(shot.title||'')}" maxlength="120"></label>
    <label>生成时长<select data-field="seconds">${videoLengths.map(seconds=>`<option value="${seconds}" ${seconds===(shot.generationSeconds??VIDEO_SECONDS)?'selected':''}>${seconds} 秒</option>`).join('')}</select></label>
    <label>分辨率<select data-field="resolution">${sizes.map(size=>`<option ${size===(shot.generationResolution??defaultVideoSize)?'selected':''}>${size}</option>`).join('')}</select></label></div>
    <div class="card"><h3>参考素材</h3><div class="row shot-reference-strip">
      ${editable()?`<button class="shot-reference-add" data-pick-assets="${esc(shot.id)}" aria-label="添加参考素材">＋</button>`:''}
      <div class="row" data-shot-reference-tiles>${shotReferenceTiles(shot)}</div></div>
    <label class="shot-auto-ref shot-tail"><input type="checkbox" data-field="previousFrame" ${shot.previousFrame&&previous?'checked':''} ${previous?'':'disabled'}>
      使用上一分镜视频尾帧</label><p class="hint">${previous?'启用后，生成使用上一镜尾帧作为首帧，关联图留在镜头中。':'上一镜定稿后可使用尾帧。'}</p></div>
    <div class="card"><div class="row spread"><h3>提示词</h3><label class="shot-auto-ref"><input type="checkbox" data-field="autoRefs" ${shot.autoRefs!==false?'checked':''}> 自动携带关联资产</label></div>
    <div class="shot-prompts"><label>前置提示词<textarea data-field="prefixPrompt" maxlength="7000" placeholder="补充风格或镜头要求">${esc(shot.prefixPrompt||'')}</textarea></label>
    <label>画面描述<textarea data-field="description" maxlength="7000" placeholder="填写人物动作、镜头和对白">${esc(shot.description)}</textarea></label></div>
    ${editable()?`<div class="row dictation-controls"><button type="button" data-action="voice-shot">语音输入</button><span class="hint" data-dictation-status role="status"></span></div>`:''}</div>
    ${editable()?`<footer class="shot-studio-actions row"><button data-action="remove-shot">移除镜头</button><button data-action="save-shot">保存镜头</button>
    <button class="primary" data-action="quote-shot" ${connected&&episode.final?'':'disabled'}>生成</button>
    ${!connected?'<span class="hint">请先连接浩量</span>':!episode.final?'<span class="hint">请先定稿本集剧本</span>':''}</footer>`:''}
  </section>`;
}
const taskStateLabels = {pending:'等待制作',processing:'制作中',completed:'已完成',failed:'失败',review_required:'待核对',submitting:'待确认受理'};
function generationQuoteView() {
  return quote ? `<section class="card quote-panel" aria-label="生成报价"><h2>确认生成</h2><p>${esc(quote.label)} · ${esc(quote.price.credits_required)} Token，可用 ${esc(quote.price.credits_available)} Token</p>
  <p class="hint">视频采用原文提示词，关闭额外付费语义编导。</p><button class="primary" data-action="submit">${quote.price.existing_task_id?'查看已有任务':'确认扣费并提交'}</button> <button data-action="cancel-quote">取消</button></section>` : '';
}
function billingView(jobs=active.jobs) {
  return `${generationQuoteView()}
  <section class="card"><h2>生成任务</h2>${jobs.map(j=>`<div class="episode"><strong>${esc(j.label)}</strong> <span class="pill">${esc(taskStateLabels[j.state] || '制作中')}</span>
  <div class="row">${connected&&!['completed','failed'].includes(j.state)?`<button data-refresh="${esc(j.id)}">查询状态</button>`:''}
  ${j.state==='completed'&&j.taskId?`<a href="/api/hao/tasks/${esc(j.taskId)}/content" download>下载结果</a>${j.assetTarget&&connected?` <button data-bind="${j.id}">设为参考图</button>`:''}`:''}</div>
  ${j.state==='completed'&&j.taskId ? (j.assetTarget?`<img class="result" alt="生成的参考图" src="/api/hao/tasks/${esc(j.taskId)}/content">`:`<video controls preload="none" src="/api/hao/tasks/${esc(j.taskId)}/content"></video>`):''}</div>`).join('') || '<p class="hint">暂无生成任务。</p>'}</section>`;
}
async function makeQuote(label, payload, target) {
  if (busy) return;
  busy = true;
  try {
    const price = await api('/api/hao/estimate', payload);
    if (price.semantic_direction?.confirmation_required) throw new Error('当前报价要求额外编导确认，未提交生成。');
    quote = {label, payload, price, ...target};
    render();
    notify('报价已返回，请核对费用。');
    document.querySelector('[data-action="submit"]')?.scrollIntoView({block:'center'});
  } finally {busy = false;}
}
function stopDictation() {
  if(!dictation)return;
  const {recognition, button, status}=dictation;
  dictation=null;
  button.textContent='语音输入';
  status.textContent='';
  recognition.abort();
}
function toggleDictation(button) {
  if(dictation){dictation.recognition.stop();return;}
  const form=button.closest('[data-shot]');
  const field=form?.querySelector('[data-field=description]');
  const status=form?.querySelector('[data-dictation-status]');
  if(!field||!status||field.disabled)return;
  const useWindows=message=>{
    status.textContent=message+' 可在输入框按 Win + H。';
    field.focus();
  };
  const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Recognition){useWindows('当前浏览器未提供网页语音识别。');return;}
  if(!window.isSecureContext){useWindows('网页语音需要安全连接。');return;}
  const recognition=new Recognition();
  recognition.lang='zh-CN';
  recognition.continuous=false;
  let received=false, failed=false;
  dictation={recognition,button,status};
  recognition.onstart=()=>{
    if(dictation?.recognition!==recognition)return;
    button.textContent='停止语音';
    status.textContent='正在聆听普通话…';
  };
  recognition.onresult=event=>{
    if(dictation?.recognition!==recognition||!field.isConnected)return;
    const spoken=Array.from(event.results).slice(event.resultIndex)
      .filter(result=>result.isFinal).map(result=>result[0].transcript).join('');
    if(!spoken)return;
    const start=field.selectionStart,end=field.selectionEnd;
    const remaining=field.maxLength-field.value.length+end-start;
    field.setRangeText(spoken.slice(0,Math.max(0,remaining)),start,end,'end');
    field.dispatchEvent(new Event('input',{bubbles:true}));
    received=true;
  };
  recognition.onerror=event=>{
    if(dictation?.recognition!==recognition)return;
    failed=true;
    const errors={'not-allowed':'麦克风权限被拒绝。','audio-capture':'没有检测到可用麦克风。',
      'service-not-allowed':'浏览器未放行语音服务。','network':'浏览器语音服务连接失败。',
      'no-speech':'没有检测到说话声。','language-not-supported':'语音服务暂不支持该语言。'};
    useWindows(errors[event.error]||'语音识别未完成。');
  };
  recognition.onend=()=>{
    if(dictation?.recognition!==recognition)return;
    dictation=null;
    button.textContent='语音输入';
    if(!failed)status.textContent=received?'已插入文字，可继续编辑。':'没有识别到内容，可重试或按 Win + H。';
  };
  try{
    status.textContent='等待麦克风和浏览器语音服务。';
    button.textContent='停止语音';
    recognition.start();
  }catch{
    dictation=null;
    button.textContent='语音输入';
    useWindows('当前环境无法启动网页语音识别。');
  }
}
function shotInput(node, shot) {
  Object.assign(shot, {title:node.querySelector('[data-field=title]').value.trim(), description:node.querySelector('[data-field=description]').value.trim(),
    prefixPrompt:node.querySelector('[data-field=prefixPrompt]').value.trim(),
    autoRefs:node.querySelector('[data-field=autoRefs]').checked,
    previousFrame:node.querySelector('[data-field=previousFrame]').checked,
    generationSeconds:Number(node.querySelector('[data-field=seconds]').value),
    generationResolution:node.querySelector('[data-field=resolution]').value});
}
async function previousFrameAsset(episode,shot) {
  const previous=episode.shots[episode.shots.indexOf(shot)-1];
  const version=previous&&confirmedClip(previous);
  if(!version)throw new Error('上一镜尚未定稿。');
  if(shot.tailFrame?.taskId===version.taskId && shot.tailFrame.assetId)return shot.tailFrame.assetId;
  const response=await fetch(mediaSource(version));
  if(!response.ok)throw new Error('无法读取上一镜定稿视频。');
  const url=URL.createObjectURL(await response.blob());
  const video=document.createElement('video');
  video.preload='auto';
  video.muted=true;
  try {
    const loaded=videoEvent(video,'loadeddata');
    video.src=url;
    await loaded;
    if(!video.videoWidth||!Number.isFinite(video.duration))throw new Error('上一镜视频无法取帧。');
    const time=Math.max(0,video.duration-0.08);
    if(time>0){
      const seeked=videoEvent(video,'seeked');
      video.currentTime=time;
      await seeked;
    }
    const canvas=document.createElement('canvas');
    const scale=Math.min(1,1280/Math.max(video.videoWidth,video.videoHeight));
    canvas.width=Math.round(video.videoWidth*scale);
    canvas.height=Math.round(video.videoHeight*scale);
    canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
    const image=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.92));
    if(!image)throw new Error('无法导出上一镜尾帧。');
    const result=await upload(new File([image],'上一镜尾帧.jpg',{type:'image/jpeg'}),false);
    shot.tailFrame={taskId:version.taskId,assetId:result.asset_id};
    return result.asset_id;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
function applyTask(job, response) {
  const task = response.task ?? response.response?.task;
  if (!task?.task_id) throw new Error('原任务仍待核对，请稍后查询。');
  job.taskId = task.task_id;
  job.state = task.state;
  if(task.credits) job.credits=task.credits;
}
async function upload(file, archiveLocal=true) {
  if (file.size > 20*1024*1024) throw new Error('参考图不能超过 20 MB。');
  if (!['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('请选择 PNG、JPEG 或 WEBP。');
  const data = await encoded(file);
  return api('/api/hao/assets', {filename:file.name, content_type:file.type, data, archive_reference:archiveLocal});
}
function encoded(file) {
  return new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('无法读取所选文件。'));
    reader.readAsDataURL(file);
  });
}
document.addEventListener('input', event=>{
  if(event.target.id==='asset-query'){assetQuery=event.target.value;$('#asset-rows').innerHTML=drawAssetRows();return;}
  if(event.target.id==='theater-query'){theaterQuery=event.target.value;$('#theater-results').innerHTML=theaterCards();return;}
  if (event.target.id!=='library-search') return;
  libraryQuery=event.target.value;
  clearTimeout(libraryTimer);
  libraryTimer=setTimeout(loadLibrary,220);
});
document.addEventListener('change', event=>{
  if (event.target.id!=='library-kind') return;
  libraryKind=event.target.value;
  loadLibrary();
});
setInterval(()=>{if(screen==='library') loadLibrary();},15000);
document.addEventListener('keydown',event=>{
  if(event.key==='Escape')hideAssetPreview();
  if (event.key==='Escape' && (drawer||editShotId||editAssetId) && !document.querySelector('dialog[open]')) {
    drawer=null;editShotId='';editAssetId='';quote=null;
    render();
  }
});
function openProject() {
  const dialog = $('#new-project');
  dialog.querySelector('form').reset();
  dialog.showModal();
}

$('#close-new').onclick = () => $('#new-project').close();
$('#new-form').onsubmit = event => {
  event.preventDefault();
  const {title, ratio} = Object.fromEntries(new FormData(event.target));
  if (!title.trim()) return notify('请输入项目名称。');
  active = {id:id(),title:title.trim(),ratio,script:'',episodes:[],assets:[],jobs:[],access:'owner',ownerId:user.id};
  projects.push(active);
  screen='project'; view='script'; drawer=null; preview=null; quote=null;
  $('#new-project').close();
  save(); render();
};
document.addEventListener('change', event => {
  if (['script-text','script-prefix'].includes(event.target.id)) save();
});
document.addEventListener('input', event=>{
  if (['script-text','script-prefix'].includes(event.target.id)) {
    if (event.target.id==='script-text') active.script=event.target.value;
    else active.prefix=event.target.value;
    preview = null;
    $('#import-confirm').disabled = true;
  }
});
document.addEventListener('submit', event=>{
  if (event.target.id !== 'asset-form' && event.target.id !== 'asset-edit-form') return;
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.target));
  if (!fields.name.trim()) return notify('请填写资产名称。');
  if(event.target.id==='asset-edit-form'){
    const asset=active.assets.find(a=>a.id===editAssetId);
    if(!asset||!editable())return;
    Object.assign(asset,fields,{name:fields.name.trim()});
  }else active.assets.push({id:id(), ...fields, name:fields.name.trim()});
  if($('#new-asset-dialog').open)$('#new-asset-dialog').close();
  save(); render();
});
document.addEventListener('change', async event=>{
  const input = event.target;
  const file = input.files?.[0];
  if (!file) return;
  const project = active;
  try {
    if (input.id === 'script-file') {
      if (file.size > 10*1024*1024) throw new Error('剧本文件最大 10 MB。');
      const result = await api('/api/import',{name:file.name, data:await encoded(file)});
      project.script = result.text;
      project.sourceText = result.text;
      project.filename = file.name;
      if (active === project) preview = null;
    } else if (input.id === 'storyboard-file') {
      const episode=selectedEpisode();
      if (!episode || !episode.final) throw new Error('先定稿这一集，再导入分镜。');
      if (file.size>2*1024*1024) throw new Error('分镜文件不能超过 2 MB。');
      const parsed=JSON.parse((await file.text()).replace(/^\uFEFF/,''));
      const incoming=normalizeStoryboard(parsed,project.assets);
      if (active!==project || selectedEpisode()!==episode) throw new Error('剧集已切换，请重新选择分镜文件。');
      if (episode.shots.length && !confirm(`把 ${incoming.length} 个镜头追加到本集现有分镜？`)) {input.value='';return;}
      episode.shots.push(...incoming);
    } else if (input.dataset.assetFile) {
      if (!confirm('将参考图上传到浩量当前 API 账户？')) {input.value=''; return;}
      const asset = project.assets.find(a=>a.id===input.dataset.assetFile);
      const result=await upload(file);
      asset.assetId=result.asset_id;
      asset.uploadedTaskId=result.local_preview_id;
      delete asset.referenceTaskId;
    } else return;
    await save(); if (active===project) render(); notify('已保存。');
  } catch(error) {notify(error.message);}
});
document.addEventListener('click', async event=>{
  const button = event.target.closest('button');
  if (!button || button.disabled || button.id==='setup' || button.closest('form') || busy) return;
  const {project,tab,episode,action,refresh,imageAsset,bind} = button.dataset;
  try {
    if (button.hasAttribute('data-screen')) {go(button.dataset.screen);return;}
    if (button.hasAttribute('data-shelf')) {shelf=button.dataset.shelf;render();return;}
    if (button.hasAttribute('data-stats-filter')) {statsFilter=button.dataset.statsFilter;render();return;}
    if (action==='refresh-stats') {await loadStats();return;}
    if (action==='logout') {await api('/api/logout',{});location.reload();return;}
    if (action==='collaborators') {await manageCollaborators();return;}
    if (action==='close-grants') {$('#grants-dialog').close();return;}
    if (action==='trash-project') {
      if(!active.trashed && !confirm('移到回收站？项目可以恢复。'))return;
      active.trashed=!active.trashed;await save();go('theater');return;
    }
    if(button.dataset.cover){active.coverTaskId=button.dataset.cover;await save();render();return;}
    if (button.hasAttribute('data-library-scope')) {
      libraryScope=button.dataset.libraryScope==='active'?(active?.id || ''):'';
      if (compactLayout.matches) drawer=null;
      render(); loadLibrary(); return;
    }
    if (button.hasAttribute('data-asset-section')) {
      if (compactLayout.matches) {drawer=null;render();}
      document.getElementById('asset-'+button.dataset.assetSection)?.scrollIntoView({block:'start',behavior:'smooth'});
      return;
    }
    if (button.hasAttribute('data-script-file')) {$('#script-file')?.click();return;}
    if (action==='close-drawer') {drawer=null;render();return;}
    if (action==='refresh-library') {loadLibrary();return;}
    if (project) {go('project',projects.find(p=>p.id===project));return;}
    if (tab) {
      view=tab;drawer=null;quote=null;editShotId='';editAssetId='';
      if(tab==='assembly')finalShotId='';
      render();
      if (view==='stats') {stats=[];drawer=null;render();await loadStats();}
      return;
    }
    if (episode) {episodeId=episode; quote=null; finalShotId='';editShotId='';render();return;}
    if (action==='new') return openProject();
    if (!active) return;
    const current = selectedEpisode();
    if (button.hasAttribute('data-shot-filter')) {shotFilter=button.dataset.shotFilter;render();return;}
    if (button.dataset.pickAssets) {
      const shot=current?.shots.find(item=>item.id===button.dataset.pickAssets);
      if(editable()&&shot)openShotAssets(shot);
      return;
    }
    if (button.dataset.editShot) {
      if(!current?.shots.some(shot=>shot.id===button.dataset.editShot))return;
      pauseStoryboard();editShotId=button.dataset.editShot;quote=null;
      const oldScroll=$('.storyboard-scroll')?.scrollTop;
      render();
      if(oldScroll&&$('.storyboard-scroll'))$('.storyboard-scroll').scrollTop=oldScroll;
      return;
    }
    if (button.dataset.editAsset) {
      editAssetId=button.dataset.editAsset;quote=null;render();return;
    }
    if (button.dataset.assetType) {assetType=button.dataset.assetType;assetQuery='';render();return;}
    if (button.dataset.finalShot) {
      const scroll=$('.final-index-list').scrollTop;
      episodeId=button.dataset.finalEpisode;finalShotId=button.dataset.finalShot;render();
      $('.final-index-list').scrollTop=scroll;return;
    }
    if (button.dataset.finalPreview) {
      await playFinalSequence([button.dataset.finalPreview]);return;
    }
    if (button.dataset.continueEpisode) {
      episodeId=button.dataset.continueEpisode;view='overview';shotFilter='all';render();return;
    }
    if(action==='voice-shot'){toggleDictation(button);return;}
    if(action==='close-sheet'){editShotId='';editAssetId='';quote=null;render();return;}
    if(action==='toggle-script'){scriptCollapsed=!scriptCollapsed;render();return;}
    if(action==='add-asset'){
      if(!editable())return;
      $('#new-asset-type').value=assetType;$('#new-asset-dialog').showModal();return;
    }
    if(button.dataset.combineEpisode){playEpisodeSequence(active.episodes.find(e=>e.id===button.dataset.combineEpisode));return;}
    if(action==='batch-final'){openFinalExport();return;}
    if(button.dataset.confirmShot||action==='withdraw-shot'){
      if(!editable())return;
      const shot=current?.shots.find(s=>s.id===editShotId);
      if(!shot)return;
      const jobId=button.dataset.confirmShot;
      if(jobId&&!availableClips(shot).some(job=>job.id===jobId))return;
      const previous={finalJobId:shot.finalJobId,selectedJobId:shot.selectedJobId};
      if(jobId){shot.finalJobId=jobId;shot.selectedJobId=jobId;}
      else {delete shot.finalJobId;delete shot.selectedJobId;}
      try{await save();}
      catch(error){Object.assign(shot,previous);throw error;}
      render();notify(jobId?'镜头已进入本集定稿。':'已撤回镜头定稿。');return;
    }
    if (action==='sample') {
      if (active.script.trim() && !confirm('用样例替换当前导入编辑区的内容？')) return;
      active.script=sample; active.prefix=''; active.filename=''; delete active.sourceText; preview=null;
    } else if (action==='restore-import') {
      if (active.script!==active.sourceText && !confirm('恢复附件正文会替换当前编辑区的文字，继续吗？')) return;
      active.script=active.sourceText;
      preview=null;
    } else if (action==='parse') {
      preview=split(active.script,(active.prefix || '').trim());
    } else if (action==='import') {
      if (active.episodes.length || !preview?.episodes || preview.episodes.some(e=>e.issue)) return;
      active.episodes=preview.episodes.map(e=>({id:id(), title:e.title,text:e.text,final:false,shots:[]}));
      view='episodes'; drawer='episodes'; preview=null;
    } else if (action==='add-episode') {
      const e={id:id(),title:'第'+(active.episodes.length+1)+'集', text:'',final:false,shots:[]};
      active.episodes.push(e); episodeId=e.id;
    } else if (action==='save-episode'||action==='finalize') {
      const title=$('#episode-title').value.trim(), text=$('#episode-text').value.trim();
      if (!title) throw new Error('请输入剧集标题。');
      const count=Array.from(text.replace(/\s/g,'')).length;
      if (action==='finalize' && (count<100||count>6000)) throw new Error('定稿正文须为 100–6,000 字。');
      current.finalVersion=action==='finalize'?{title,text}:finalScript(current);
      Object.assign(current,{title,text,final:Boolean(current.finalVersion)});
    } else if (action==='draft-shots'||action==='add-shot') {
      const descriptions = action==='draft-shots' ? finalScript(current).text.split(/\n+/).map(x=>x.trim()).filter(Boolean) : [''];
      const newShots=descriptions.map(description=>({id:id(),description,refs:[]}));
      current.shots.push(...newShots);
      if(action==='add-shot') editShotId=newShots[0].id;
    } else if (['save-shot','quote-shot','remove-shot'].includes(action)) {
      const node=button.closest('[data-shot]');
      const shot=current?.shots.find(s=>s.id===node?.dataset.shot);
      if(!editable() || !shot || shot.id!==editShotId) return;
      stopDictation();
      if(action==='save-shot'){
        const previous={...shot};
        shotInput(node,shot);
        busy=true;
        try {await save();} catch(error){Object.assign(shot,previous);throw error;}
        updateShotCard(shot,current.shots.indexOf(shot));
        notify('镜头 '+(current.shots.indexOf(shot)+1)+' 已保存。');
        return;
      }
      if (action==='remove-shot') {
        if (!confirm('移除这个镜头？已经提交的生成任务仍保留。')) return;
        current.shots=current.shots.filter(s=>s!==shot);editShotId='';
      } else shotInput(node,shot);
      if (action==='quote-shot') {
        button.disabled=true;
        button.textContent='正在核对费用…';
        shotGenerationStatus('正在向浩量核对费用，请稍候。');
        busy=true;
        try {
          if (!shot.description) throw new Error('请填写画面描述。');
          const refs=shot.previousFrame||shot.autoRefs===false?[]:active.assets.filter(a=>shot.refs.includes(a.id));
          if (refs.some(a=>!a.assetId)) throw new Error('所选资产需要先绑定参考图。');
          let assetIds=refs.map(asset=>asset.assetId);
          if(shot.previousFrame){
            assetIds=[await previousFrameAsset(current,shot)];
          }
          const operation=assetIds.length>1?'video.reference':assetIds.length?'video.animate':'video.generate';
          const description=[shot.prefixPrompt,shot.description].filter(Boolean).join('\n');
          if (description.length>7000) throw new Error('合并资产描述后超过 7000 字符。');
          await save();
          busy=false;
          return await makeQuote(finalScript(current).title+' · 镜头 '+(current.shots.indexOf(shot)+1),
              {operation,description,asset_ids:assetIds,
                options:{aspect_ratio:active.ratio,output_size:shot.generationResolution,length_seconds:shot.generationSeconds,semantic_direction:'disabled'}}, {episodeId:current.id, shotId:shot.id});
        } catch(error) {
          shotGenerationStatus(`核价失败。${error.message} 可点击「生成」重试。`, true);
          return;
        } finally {
          busy=false;
          button.disabled=false;
          button.textContent='生成';
        }
      }
    } else if (imageAsset) {
      const asset=active.assets.find(a=>a.id===imageAsset);
      return await makeQuote(asset.name+' · 参考图',{operation:'image.omni',
        description:asset.prompt || asset.type+' '+asset.name+' '+asset.description},{assetTarget:asset.id});
    } else if (action==='cancel-quote') {
      quote=null;
    } else if (action==='submit') {
      if (!quote) return;
      busy=true;
      const pending=quote;
      const job={id:id(),label:pending.label,state:'submitting',assetTarget:pending.assetTarget, episodeId:pending.episodeId, shotId:pending.shotId};
      active.jobs.unshift(job);
      quote=null; render();
      await save();
      try {
        const existing=pending.price.existing_task_id;
        if (existing) job.taskId=existing;
        const response=existing ? await api('/api/hao/tasks/'+encodeURIComponent(existing))
          : await api('/api/hao/tasks',pending.payload,job.id,pending.price.total_credits_required??pending.price.credits_required);
        applyTask(job,response);
      } finally {await save(); render();}
    } else if (action==='export-episode'||action==='export-preview') {
      if (!current) return;
      busy=true;
      const progress=$('#export-progress');
      const clips=current.shots.map(shot=>({job:confirmedClip(shot), caption:shot.caption || ''}));
      if (action==='export-episode' && (!clips.length || clips.some(clip=>!clip.job))) {
        throw new Error('请为每个镜头选择成片。');
      }
      const available=clips.filter(clip=>clip.job);
      if (!available.length) throw new Error('请先选择至少一个镜头成片。');
      const name=current.title+(action==='export-preview'?' - 样片':' - 成片');
      progress.textContent='正在准备素材…';
      try {
        await exportClips(available, active.ratio, name, progress);
        notify('已生成下载文件。');
      } catch(error) {
        progress.textContent=error.message;
        throw error;
      }
      return;
    } else if (action==='shot-up'||action==='shot-down') {
      const index=current.shots.findIndex(s=>s.id===button.closest('[data-assembly-shot]').dataset.assemblyShot);
      const next=index+(action==='shot-up'?-1:1);
      if (index<0||next<0||next>=current.shots.length) return;
      [current.shots[index],current.shots[next]]=[current.shots[next],current.shots[index]];
    } else if (refresh) {
      const job=active.jobs.find(j=>j.id===refresh);
      if (!job) return;
      busy=true;
      button.disabled=true;
      button.textContent='正在查询…';
      try {
        const path=job.taskId ? '/tasks/'+encodeURIComponent(job.taskId) : '/requests/'+encodeURIComponent(job.id);
        applyTask(job,await api('/api/hao'+path));
        await save();
        render();
        const message=job.state==='completed'&&job.shotId ? '已完成，视频已加入草稿素材。' : `浩量最新状态：${taskStateLabels[job.state] || '制作中'}`;
        shotGenerationStatus(message);
        if (!editShotId) notify(message);
      } catch(error) {
        const message=job.state==='processing' ? '制作中 · 暂未查到更新' : `暂未查到更新。${error.message}`;
        shotGenerationStatus(message);
        if (!editShotId) notify(message);
      } finally {
        button.disabled=false;
        button.textContent='查询状态';
      }
      return;
    } else if (bind) {
      busy=true;
      const job=active.jobs.find(j=>j.id===bind), asset=active.assets.find(a=>a.id===job.assetTarget);
      if (!asset) throw new Error('找不到对应资产。');
      const result=await fetch('/api/hao/tasks/'+encodeURIComponent(job.taskId)+'/content');
      if (!result.ok) throw new Error('参考图暂不可读取。');
      asset.referenceTaskId=job.taskId;
      delete asset.uploadedTaskId;
      asset.assetId=(await upload(new File([await result.blob()],'reference.'+(result.headers.get('Content-Type')?.split('/')[1] || 'png'),
        {type:result.headers.get('Content-Type')}),false)).asset_id;
    } else return;
    await save(); render();
  } catch(error) {
    if (action==='submit' && editShotId) shotGenerationStatus(error.message, true);
    notify(error.message);
  }
  finally {busy=false;}
});
async function boot(){
  const state=await api('/api/session');
  user=state.user;initialized=state.initialized;
  if (!user) {
    $('.layout').hidden=true;
    $('#login-page').hidden=false;
    $('#login-title').textContent=initialized?'登录工作台':'创建首个管理员';
    $('#login-message').textContent=initialized?'使用管理员分配的账号登录。':'先为当前工作台设置管理员账号和密码。';
    $('#login-submit').textContent=initialized?'登录':'创建管理员';
    $('#login-password').autocomplete=initialized?'current-password':'new-password';
    return;
  }
  const [records,config]=await Promise.all([api('/api/projects'),api('/api/config')]);
  projects=records;connected=config.connected;
  projectShadow=new Map(records.map(p=>[p.id,JSON.stringify(p)]));
  go('home');
}
$('#login-form').onsubmit=async event=>{
  event.preventDefault();
  const fields=Object.fromEntries(new FormData(event.target));
  const button=$('#login-submit');
  button.disabled=true;
  try{await api(initialized?'/api/login':'/api/setup',fields);event.target.reset();location.reload();}
  catch(error){$('#login-status').textContent=error.message;}
  finally{button.disabled=false;}
};
document.addEventListener('submit',async event=>{
  const form=event.target;
  if(form.id!=='client-form'&&!form.dataset.client&&form.id!=='grants-form')return;
  event.preventDefault();
  const values=Object.fromEntries(new FormData(form));
  try {
    if(form.id==='grants-form'){
      await api('/api/projects/'+active.id+'/grants',values);$('#grants-dialog').close();notify('已保存协作权限。');
    } else {
      const body=form.dataset.client?{userId:form.dataset.client,quota:Number(values.quota)}:{...values,quota:Number(values.quota)};
      customers=await api('/api/users',body);render();notify('已保存账号额度。');
    }
  } catch(error){notify(error.message);}
});
try{await boot();}catch(error){notify(error.message);}
const setupDialog = $('#setup-dialog');
$('#setup').onclick = () => {
  $('#setup-status').textContent = '';
  setupDialog.showModal();
};
$('#close-setup').onclick = () => setupDialog.close();
setupDialog.addEventListener('close', () => $('#setup-form').reset());
$('#setup-form').onsubmit = async event => {
  event.preventDefault();
  const field = $('#platform-key');
  const status = $('#setup-status');
  const button = $('#check-setup');
  button.disabled = true;
  status.textContent = '正在检查浩量连接…';
  try {
    const {balance} = await api('/api/config', {key:field.value});
    field.value = '';

    connected = true;
    status.textContent = '连接成功。可用额度 ' + balance.credits_available + ' ' + (balance.unit || 'Token') + '。';
    render();
  } catch (error) {
    connected = false;
    status.textContent = error.message;
    render();
  } finally {
    button.disabled = false;
  }
};



function availableClips(shot) {
  return active.jobs.filter(job => job.state==='completed' && job.taskId && !job.assetTarget
    && (job.shotId===shot.id || !job.shotId&&shot.selectedJobId===job.id));
}
function chosenClip(shot) {
  const candidates=availableClips(shot);
  if (shot.selectedJobId !== undefined) return candidates.find(job=>job.id===shot.selectedJobId);
  return candidates.find(job=>job.shotId===shot.id);
}
function finalThumbnail(job,label,attrs,selected=false) {
  return `<button type="button" class="final-tile ${selected?'active':''}" ${attrs}
    aria-label="${esc(label)}" aria-pressed="${selected}">
    ${job?`<video muted preload="metadata" src="${esc(mediaSource(job))}#t=0.01"></video>`:'<span class="final-empty-icon" aria-hidden="true">▷</span>'}
    <strong>${esc(label)}</strong></button>`;
}
function assemblyView() {
  const ep=selectedEpisode();
  if(!ep)return '<section class="card"><h2>定稿</h2><p class="hint">请先创建剧集。</p></section>';
  const shot=ep.shots.find(s=>s.id===finalShotId)||ep.shots.find(confirmedClip)||ep.shots[0];
  const final=shot&&confirmedClip(shot);
  const versions=shot?availableClips(shot):[];
  const selected=final||versions[0];
  return `<div class="final-board">
    <section class="final-index" aria-label="剧集和分镜">
      <div class="final-toolbar"><h2>定稿分镜</h2><button class="primary" data-action="batch-final">批量导出 ZIP</button></div>
      <div class="final-index-list">${active.episodes.map((e,index)=>`<section class="final-episode">
        <div class="row spread"><h3>第 ${index+1} 集</h3><div class="row">
        <button data-combine-episode="${esc(e.id)}" ${e.shots.some(confirmedClip)?'':'disabled'}>组合播放</button>
        <button data-continue-episode="${esc(e.id)}">继续制作</button></div></div>
        <div class="final-tiles">${e.shots.map((item,i)=>finalThumbnail(confirmedClip(item),'分镜 '+(i+1),
          `data-final-episode="${esc(e.id)}" data-final-shot="${esc(item.id)}"`,item===shot)).join('')||'<p class="hint">本集暂无分镜。</p>'}</div>
      </section>`).join('')}</div>
    </section>
    <section class="final-player">
      <h2>第 ${active.episodes.indexOf(ep)+1} 集${shot?` · 分镜 ${ep.shots.indexOf(shot)+1}${shot.title?' · '+esc(shot.title):''}`:''}</h2>
      ${selected?`<video id="final-preview" controls playsinline preload="metadata" src="${esc(mediaSource(selected))}"></video>`:'<div class="shot-result-empty">暂无视频</div>'}
      ${versions.length?`<h3>所有视频 <small>${versions.length} 个版本</small></h3><div class="final-versions">
        ${versions.map((job,index)=>finalThumbnail(job,job===final?'定稿':'版本 '+(index+1),`data-final-preview="${esc(job.id)}"`,job===selected)).join('')}</div>`:''}
      ${final?`<details class="final-extra"><summary>单集视频导出</summary>
        <div class="row"><button data-action="export-episode" ${ep.shots.every(confirmedClip)?'':'disabled'}>导出成片</button>
        <button data-action="export-preview">合成已定稿镜头</button></div>
        ${editable()?`<label>该镜头的导出字幕<input data-final-caption="${esc(shot.id)}" maxlength="120" value="${esc(shot.caption||'')}"></label>`:''}
        <p id="export-progress" class="hint" role="status"></p><div id="export-result"></div></details>`:''}
    </section></div>`;
}
function finalDialog(title,content) {
  const dialog=document.createElement('dialog');
  dialog.className='final-dialog';
  dialog.setAttribute('aria-label',title);
  dialog.innerHTML=`<header class="row spread"><h2>${esc(title)}</h2><button type="button" aria-label="关闭">关闭</button></header>${content}`;
  dialog.querySelector('header button').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{dialog.querySelector('video')?.pause();dialog.remove();},{once:true});
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
function playEpisodeSequence(episode) {
  if(!episode)return;
  const clips=episode.shots.flatMap((shot,index)=>{
    const job=confirmedClip(shot);
    return job?[{job,index}]:[];
  });
  if(!clips.length)return;
  const dialog=finalDialog('第 '+(active.episodes.indexOf(episode)+1)+' 集 · 组合播放',
    `<div class="sequence-stage"><video class="sequence-player" playsinline preload="auto"></video>
      <span class="sequence-shot"></span><p role="status" hidden></p>
      <div class="sequence-controls"><button type="button" data-sequence-play>播放</button>
        <input type="range" min="0" max="1" step="any" value="0" aria-label="整集播放进度" disabled>
        <output>00:00 / --:--</output><button type="button" data-sequence-mute>静音</button></div></div>
    <div class="sequence-nav">${clips.map(({job,index},i)=>finalThumbnail(job,'分镜 '+(index+1),`data-sequence-index="${i}"`,i===0)).join('')}</div>`);
  dialog.classList.add('sequence-dialog');
  const player=dialog.querySelector('video'), status=dialog.querySelector('[role=status]');
  const buttons=[...dialog.querySelectorAll('[data-sequence-index]')];
  const progress=dialog.querySelector('input'), time=dialog.querySelector('output');
  const play=dialog.querySelector('[data-sequence-play]'), mute=dialog.querySelector('[data-sequence-mute]');
  const durations=clips.map(()=>null);
  let current=0, targetTime=0, total=null, offsets=[], dragging=false;
  function clock(seconds) {
    const whole=Math.floor(seconds);
    return `${String(Math.floor(whole/60)).padStart(2,'0')}:${String(whole%60).padStart(2,'0')}`;
  }
  function updateTime(position=player.currentTime) {
    const elapsed=(offsets[current]??0)+position;
    if(!dragging) {
      progress.value=String(elapsed);
      time.textContent=`${offsets[current]===null?'--:--':clock(elapsed)} / ${total===null?'--:--':clock(total)}`;
    }
  }
  function readDuration(index,video) {
    if(!Number.isFinite(video.duration)||video.duration<=0)return;
    durations[index]=video.duration;
    let sum=0;
    offsets=durations.map(duration=>{
      const start=sum;
      sum=sum===null||duration===null?null:sum+duration;
      return start;
    });
    total=sum;
    progress.disabled=total===null;
    if(total!==null)progress.max=String(total);
    updateTime();
  }
  function load(index,position=0,autoplay=true) {
    const changed=index!==current||!player.src;
    current=index;
    targetTime=position;
    status.hidden=true;
    dialog.querySelector('.sequence-shot').textContent='分镜 '+(clips[index].index+1);
    buttons.forEach((button,i)=>{
      button.classList.toggle('active',i===index);
      button.setAttribute('aria-pressed',i===index);
    });
    if(changed)player.src=mediaSource(clips[index].job);
    if(!changed&&player.readyState>=1)player.currentTime=position;
    updateTime(position);
    if(autoplay)player.play().catch(()=>{});
  }
  buttons.forEach((button,index)=>{
    const preview=button.querySelector('video');
    preview.onloadedmetadata=()=>readDuration(index,preview);
    readDuration(index,preview);
    button.onclick=()=>load(index);
  });
  player.onloadedmetadata=()=>{
    if(targetTime>0)player.currentTime=targetTime;
    readDuration(current,player);
  };
  player.ontimeupdate=()=>updateTime();
  player.onended=()=>{if(current+1<clips.length)load(current+1);};
  player.onplay=player.onpause=()=>{play.textContent=player.paused?'播放':'暂停';};
  player.onerror=()=>{status.hidden=false;status.textContent='当前分镜无法播放，可点选其他分镜。';};
  play.onclick=()=>{
    if(player.ended)load(0);
    else if(player.paused)player.play().catch(()=>{});
    else player.pause();
  };
  player.onclick=play.onclick;
  mute.onclick=()=>{player.muted=!player.muted;mute.textContent=player.muted?'取消静音':'静音';};
  progress.oninput=()=>{dragging=true;time.textContent=`${clock(Number(progress.value))} / ${clock(total)}`;};
  progress.onchange=()=>{
    const position=Number(progress.value);
    const index=offsets.findLastIndex(start=>start<=position);
    dragging=false;
    load(index,position-offsets[index],!player.paused);
  };
  dialog.addEventListener('close',()=>{player.removeAttribute('src');player.load();},{once:true});
  load(0);
}
async function playFinalSequence(jobIds) {
  const player=$('#final-preview');
  const jobs=jobIds.map(id=>active.jobs.find(job=>job.id===id)).filter(Boolean);
  if(!player||!jobs.length)return;
  document.querySelectorAll('[data-final-preview]').forEach(button=>{
    const selected=button.dataset.finalPreview===jobIds[0];
    button.classList.toggle('active',selected);
    button.setAttribute('aria-pressed',selected);
  });
  let index=0;
  player.hidden=false;
  player.onended=()=>{
    index++;
    if(index>=jobs.length)return;
    player.src=mediaSource(jobs[index]);
    player.play().catch(error=>notify(error.message));
  };
  player.src=mediaSource(jobs[index]);
  await player.play();
}
function openFinalExport() {
  const groups=active.episodes.map((episode,index)=>({number:index+1,clips:episode.shots.flatMap((shot,i)=>{
    const job=confirmedClip(shot);
    return job?[{job,number:i+1}]:[];
  })}));
  const filename=(active.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').slice(0,100)||'短剧')+' - 定稿.zip';
  const dialog=finalDialog('批量导出定稿',`<form class="final-export-form">
    <label><input type="checkbox" data-select-all checked> 全选可导出剧集</label>
    <div class="final-export-list">${groups.map(({number,clips})=>`<label><input type="checkbox" name="episode" value="${number}" ${clips.length?'checked':'disabled'}> 第 ${number} 集 <small>${clips.length} 个已定稿分镜</small></label>`).join('')}</div>
    <p role="status" class="hint">每集一个文件夹，按分镜顺序保存视频。</p>
    <button class="primary" ${groups.some(group=>group.clips.length)?'':'disabled'}>${window.showDirectoryPicker?'选择目录并导出':'下载 ZIP'}</button></form>`);
  const form=dialog.querySelector('form'), status=form.querySelector('[role=status]');
  const all=form.querySelector('[data-select-all]'), checks=[...form.querySelectorAll('[name=episode]:enabled')];
  const submit=form.querySelector('button'), close=dialog.querySelector('header button');
  all.disabled=!checks.length;
  all.onchange=()=>{checks.forEach(input=>input.checked=all.checked);submit.disabled=!all.checked;};
  checks.forEach(input=>input.onchange=()=>{
    const count=checks.filter(check=>check.checked).length;
    all.checked=count===checks.length;
    all.indeterminate=count>0&&count<checks.length;
    submit.disabled=!count;
  });
  dialog.addEventListener('cancel',event=>{if(close.disabled)event.preventDefault();});
  form.onsubmit=async event=>{
    event.preventDefault();
    if(submit.disabled)return;
    const selected=new Set(new FormData(form).getAll('episode').map(Number));
    const entries=groups.filter(group=>selected.has(group.number)).flatMap(group=>group.clips.map(clip=>({
      source:mediaSource(clip.job),
      name:`第${String(group.number).padStart(2,'0')}集/分镜${String(clip.number).padStart(3,'0')}.mp4`
    })));
    submit.disabled=close.disabled=true;
    try {
      const directory=window.showDirectoryPicker?await window.showDirectoryPicker({mode:'readwrite'}):null;
      const zip=await buildFinalZip(entries,status);
      if(directory){
        let name=filename;
        for(let i=2;;i++){
          try {await directory.getFileHandle(name);name=filename.slice(0,-4)+` (${i}).zip`;}
          catch(error){if(error.name==='NotFoundError')break;throw error;}
        }
        const file=await directory.getFileHandle(name,{create:true});
        await zip.stream().pipeTo(await file.createWritable());
        status.textContent=`已保存 ${name}`;
      } else {
        const url=URL.createObjectURL(zip), link=document.createElement('a');
        link.href=url;link.download=filename;link.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
        status.textContent='ZIP 下载已开始。';
      }
    } catch(error){if(error.name!=='AbortError')status.textContent=error.message;}
    finally {submit.disabled=!checks.some(input=>input.checked);close.disabled=false;}
  };
}
async function buildFinalZip(entries,status) {
  const table=Uint32Array.from({length:256},(_,index)=>{
    let value=index;
    for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);
    return value;
  });
  const parts=[], central=[], encoder=new TextEncoder();
  let offset=0, directorySize=0;
  if(entries.length>65535)throw new Error('文件数量过多，请分批导出。');
  for(const [index,entry] of entries.entries()){
    status.textContent=`正在打包 ${index+1} / ${entries.length}`;
    const response=await fetch(entry.source);
    if(!response.ok)throw new Error(`无法读取 ${entry.name}`);
    const blob=await response.blob(), name=encoder.encode(entry.name);
    if(offset+blob.size+directorySize+name.length*2+98>=0xffffffff)throw new Error('ZIP 超过 4 GB，请分批导出。');
    let crc=0xffffffff;
    for await(const chunk of blob.stream())for(const byte of chunk)crc=(crc>>>8)^table[(crc^byte)&255];
    const header=new DataView(new ArrayBuffer(30)), item=new DataView(new ArrayBuffer(46));
    header.setUint32(0,0x04034b50,true);
    header.setUint16(4,20,true);
    header.setUint16(6,0x800,true);
    header.setUint16(12,33,true);
    header.setUint32(14,crc^0xffffffff,true);
    header.setUint32(18,blob.size,true);
    header.setUint32(22,blob.size,true);
    header.setUint16(26,name.length,true);
    item.setUint32(0,0x02014b50,true);
    item.setUint16(4,20,true);
    new Uint8Array(item.buffer).set(new Uint8Array(header.buffer,4,26),6);
    item.setUint32(42,offset,true);
    parts.push(header.buffer,name,blob);
    central.push(item.buffer,name);
    offset+=30+name.length+blob.size;
    directorySize+=46+name.length;
  }
  const end=new DataView(new ArrayBuffer(22));
  end.setUint32(0,0x06054b50,true);
  end.setUint16(8,entries.length,true);
  end.setUint16(10,entries.length,true);
  end.setUint32(12,directorySize,true);
  end.setUint32(16,offset,true);
  return new Blob([...parts,...central,end.buffer],{type:'application/zip'});
}
document.addEventListener('change',event=>{
  if(!event.target.matches('[data-final-caption]')||!editable())return;
  const shot=selectedEpisode()?.shots.find(item=>item.id===event.target.dataset.finalCaption);
  if(shot){shot.caption=event.target.value.trim();save();}
});
function videoEvent(video, name, signal) {
  return new Promise((resolve,reject)=>{
    const controller=new AbortController();
    const finish=(error)=>{
      clearTimeout(timeout);
      controller.abort();
      if (error) reject(error); else resolve();
    };
    const timeout=setTimeout(()=>finish(new Error('读取或播放镜头超时。')), Math.max(30000,(video.duration+15)*1000)||30000);
    if(signal?.aborted)return finish(signal.reason);
    signal?.addEventListener('abort',()=>finish(signal.reason),{signal:controller.signal});
    video.addEventListener(name,()=>finish(),{signal:controller.signal});
    video.addEventListener('error',()=>finish(new Error('浏览器无法解码该镜头。')),{signal:controller.signal});
  });
}
function paintFrame(canvas, context, video, caption) {
  const {width,height}=canvas;
  context.fillStyle='#000';
  context.fillRect(0,0,width,height);
  if (video.readyState>=2) {
    const scale=Math.min(width/video.videoWidth,height/video.videoHeight);
    const w=video.videoWidth*scale,h=video.videoHeight*scale;
    context.drawImage(video,(width-w)/2,(height-h)/2,w,h);
  }
  if (!caption) return;
  context.font='600 30px "Microsoft YaHei", sans-serif';
  context.textAlign='center';
  context.textBaseline='middle';
  const lines=[];
  let line='';
  for (const char of caption) {
    if (context.measureText(line+char).width>width-88) {lines.push(line);line='';}
    line+=char;
  }
  if (line) lines.push(line);
  const top=height-70-lines.length*39;
  context.fillStyle='rgba(0,0,0,.68)';
  context.fillRect(24,top-8,width-48,lines.length*39+16);
  context.fillStyle='white';
  lines.forEach((text,index)=>context.fillText(text,width/2,top+19+index*39));
}
async function exportClips(clips, ratio, name, progress) {
  const output=$('#export-result');
  const previous=output.querySelector('a')?.href;
  if (previous) URL.revokeObjectURL(previous);
  output.replaceChildren();
  const {blob}=await composeClips(clips,ratio,progress);
  const extension=blob.type==='video/mp4'?'mp4':'webm';
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;
  link.download=name+'.'+extension;
  link.textContent='下载 '+extension.toUpperCase();
  const preview=document.createElement('video');
  preview.controls=true;
  preview.src=url;
  output.replaceChildren(link,preview);
  progress.textContent=`合成完成 · ${(blob.size/1000000).toFixed(2)} MB`;
}
async function composeClips(clips, ratio, progress, signal) {
  const types=['video/mp4;codecs=avc1.42001f,mp4a.40.2','video/mp4','video/webm;codecs=vp8,opus','video/webm'];
  const mime=types.find(type=>window.MediaRecorder?.isTypeSupported(type));
  if (!mime) throw new Error('当前浏览器不支持视频合成。');
  const canvas=document.createElement('canvas');
  [canvas.width,canvas.height]=ratio==='16:9'?[1280,720]:[720,1280];
  const context=canvas.getContext('2d');
  const stream=canvas.captureStream(30);
  const audio=new AudioContext();
  const video=document.createElement('video');
  video.playsInline=true;
  const source=audio.createMediaElementSource(video);
  const destination=audio.createMediaStreamDestination();
  source.connect(destination);
  for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
  let recorder, frame, mediaUrl, caption='';
  const files=[], starts=[];
  let duration=0;
  try {
    await audio.resume();
    for (const [index,clip] of clips.entries()) {
      progress.textContent=`正在读取素材 ${index+1} / ${clips.length}…`;
      const response=await fetch(mediaSource(clip.job),{signal});
      if (!response.ok) throw new Error(`第 ${index+1} 个素材读取失败，请检查浩量连接。`);
      files.push(await response.blob());
    }
    const parts=[];
    recorder=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:4500000});
    recorder.addEventListener('dataavailable',event=>{if(event.data.size) parts.push(event.data);});
    const recorded=new Promise((resolve,reject)=>{
      recorder.addEventListener('stop',resolve,{once:true});
      recorder.addEventListener('error',()=>reject(new Error('浏览器编码失败。')),{once:true});
    });
    recorded.catch(()=>{});
    for (const [index,file] of files.entries()) {
      mediaUrl=URL.createObjectURL(file);
      const loaded=videoEvent(video,'loadeddata',signal);
      video.src=mediaUrl;
      await loaded;
      if (!Number.isFinite(video.duration)) throw new Error('无法读取分镜时长。');
      starts.push(duration);
      duration+=video.duration;
      caption=clips[index].caption||'';
      paintFrame(canvas,context,video,caption);
      progress.textContent=`正在合成镜头 ${index+1} / ${files.length}…`;
      if (recorder.state==='inactive') recorder.start(500);
      else recorder.resume();
      const paint=()=>{paintFrame(canvas,context,video,caption);frame=requestAnimationFrame(paint);};
      frame=requestAnimationFrame(paint);
      const ended=videoEvent(video,'ended',signal);
      ended.catch(()=>{});
      await video.play();
      await ended;
      cancelAnimationFrame(frame);
      if (index<files.length-1) recorder.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(mediaUrl);
      mediaUrl=null;
    }
    recorder.stop();
    await recorded;
    const extension=mime.startsWith('video/mp4')?'mp4':'webm';
    const blob=new Blob(parts,{type:'video/'+extension});
    if (!blob.size) throw new Error('视频编码未产生可下载的数据。');
    return {blob,starts};
  } finally {
    cancelAnimationFrame(frame);
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    if (recorder && recorder.state!=='inactive') recorder.stop();
    stream.getTracks().forEach(track=>track.stop());
    await audio.close();
  }
}

function normalizeStoryboard(file, assets) {
  if (!Array.isArray(file?.items)||!file.items.length||file.items.length>100) {
    throw new Error('JSON 需要包含 1–100 项 items。');
  }
  const numbers=new Set();
  const shots=file.items.map((item,index)=>{
    const seq=item.shot_no ?? index+1;
    const description=typeof item.video_prompt==='string'?item.video_prompt.trim():'';
    if (!Number.isInteger(seq)||seq<1||numbers.has(seq)) throw new Error('第 '+(index+1)+' 项集内镜号无效或重复。');
    if (!description||description.length>7000) {
      throw new Error('镜头 '+seq+' 需要填写提示词，最多 7,000 字。');
    }
    numbers.add(seq);
    const names=item.asset_names ?? [];
    if (!Array.isArray(names)||names.some(name=>typeof name!=='string')) throw new Error('镜头 '+seq+' 的资产必须是名称数组。');
    const refs=names.map(name=>{
      const matches=assets.filter(asset=>asset.name===name);
      if (matches.length!==1) throw new Error('镜头 '+seq+' 无法唯一关联共享资产「'+name+'」。');
      return matches[0].id;
    });
    const title=typeof item.title==='string'?item.title.trim().slice(0,120):'';
    const seconds=Number(item.duration_ms)/1000;
    return {seq,id:id(),title,description,refs:[...new Set(refs)],
      generationSeconds:videoLengths.includes(seconds)?seconds:VIDEO_SECONDS,
      generationResolution:sizes.includes(item.output_size)?item.output_size:defaultVideoSize};
  });
  return shots.sort((a,b)=>a.seq-b.seq).map(({seq,...shot})=>shot);
}


