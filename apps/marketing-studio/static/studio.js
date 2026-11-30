'use strict';
let claimToken='';
if(location.hash.startsWith('#claim=')){
  const candidate=location.hash.slice(7);
  history.replaceState(null,'',location.pathname+location.search);
  if(/^[A-Za-z0-9_-]{43,128}$/.test(candidate))claimToken=candidate;
}
const app = document.querySelector('#app');
const modal = document.querySelector('#modal');
const menus = [
  ['dashboard','통합 대시보드','◈','워크스페이스','상품별 제작 현황과 다음 작업을 확인하세요.'],
  ['research','리서치 센터','⌕','리서치','상품 설명, 리뷰, 검색어와 시장 자료를 근거로 모으세요.'],
  ['products','상품 관리','▦','','캠페인에 사용할 상품 정보와 소구점을 관리하세요.'],
  ['insights','고객 인사이트','◎','','자료에서 고객의 동기와 구매 장벽을 찾아보세요.'],
  ['knowledge','마케팅 지식센터','▤','','기획에 활용할 마케팅 방법론과 표현 방식을 탐색하세요.'],
  ['references','레퍼런스 라이브러리','▧','','다시 활용할 광고 사례와 출처를 기록하세요.'],
  ['plans','광고 전략 및 기획','✧','크리에이티브','고객 근거를 바탕으로 여러 광고 방향을 비교하세요.'],
  ['messages','메시지 생성','≡','','기획별 헤드라인부터 대본까지 편집하세요.'],
  ['images','이미지 스튜디오','▣','','검토할 메시지와 규격을 선택해 이미지 소재를 제작하세요.'],
  ['videos','영상 스튜디오','▷','','메시지와 대본을 영상 소재로 제작하세요.'],
  ['assets','소재 보관함','▥','','제작한 이미지와 영상을 확인하고 내려받으세요.'],
  ['reviews','품질 검수 및 승인','✓','광고 운영','소재와 근거를 확인하고 승인 결과를 남기세요.'],
  ['meta','Meta 광고 운영','∞','','승인된 소재로 Meta 광고 등록 데이터를 준비하세요.'],
  ['google','Google 광고 운영','G','','승인된 소재로 Google 광고 등록 데이터를 준비하세요.'],
  ['metrics','광고 성과 분석','▥','','캠페인별 실측 비용, 수익과 공헌이익을 기록하세요.'],
  ['learning','성공 전략 학습','↗','','성과 근거를 다음 광고 기획에 반영하세요.'],
  ['agent-control','AI Agent Control Center','✣','관리','에이전트 설정과 연결 상태를 확인하고 실행을 관리하세요.'],
  ['agents','기존 에이전트 작업 기록','◷','','기존 제작 작업의 대기열과 실행 기록을 확인하세요.'],
  ['settings','시스템 및 직원 권한 관리','⚙','','운영 한도, 직원 계정과 데이터 백업을 관리하세요.']
];
const copyFields = {topic:'광고 주제',core:'핵심 메시지',hook:'후킹 문구',headline:'헤드라인',subhead:'보조 문구',body:'광고 본문',cta:'행동 유도 문구',imageText:'이미지 삽입 문구',script:'영상 대본',narration:'나레이션',captions:'자막',landing:'랜딩페이지 메시지'};
const roles = {admin:'관리자',editor:'편집자',reviewer:'검수자',viewer:'열람자'};
const statuses = {queued:'대기',running:'진행 중',completed:'완료',failed:'실패',cancelled:'취소됨',approved:'승인',rejected:'반려',pending:'검토 대기',draft:'초안',candidate:'후보',ready:'준비 완료',prepared:'모의 등록 준비',stale:'재검토 필요',learned:'성공 전략 확인',insufficient:'표본 수집 중','no-winner':'확인된 성공 전략 없음'};
let session={}, state={}, selected='', page='dashboard', poll, loading=false, busy=false, noticeTimer;
let query='', filter='', knowledgePage=0;
const esc = v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rows = key=>Array.isArray(state[key])?state[key]:[];
const scoped = key=>rows(key).filter(r=>String(r.productId)===selected);
const byId = (key,id)=>rows(key).find(r=>String(r.id)===String(id));
const product = ()=>byId('products',selected);
const title = r=>r?.title||r?.name||r?.text||r?.id||'';
const role = ()=>String(session.user?.role||'').toLowerCase();
const canEdit = ()=>['admin','editor'].includes(role());
const canReview = ()=>['admin','reviewer'].includes(role());
const status = v=>statuses[v]||v||'';
const stored = key=>{try{return localStorage.getItem(key)||''}catch{return ''}};
const remember = (key,value)=>{try{localStorage.setItem(key,value)}catch{}};
const brand = '<div class="brand"><span class="mark">yk</span><div>Creative Studio<small>YK INTELLIGENCE</small></div></div>';
const opt = (v,label,sel)=>'<option value="'+esc(v)+'" '+(String(v)===String(sel)?'selected':'')+'>'+esc(label)+'</option>';
const button = (a,label,id='',secondary=false)=>'<button type="button" data-do="'+esc(a)+'" data-id="'+esc(id)+'" class="'+(secondary?'secondary':'')+'">'+esc(label)+'</button>';
const empty = text=>'<div class="empty">'+esc(text)+'</div>';
const section = (label,action='')=>'<div class="sectionhead"><h2>'+esc(label)+'</h2>'+action+'</div>';
const pill = value=>value?'<span class="pill">'+esc(status(value))+'</span>':'';
const card = (name,body='',actions='',badge='')=>'<article class="card">'+pill(badge)+'<h3>'+esc(name)+'</h3>'+body+(actions?'<div class="actions">'+actions+'</div>':'')+'</article>';
const collection = (items,render,blank)=>items.length?'<div class="cards">'+items.map(render).join('')+'</div>':empty(blank);
const para = value=>value?'<p>'+esc(value)+'</p>':'';
const dl = pairs=>'<dl>'+pairs.filter(([,v])=>v!==undefined&&v!==null&&v!=='').map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(typeof v==='object'?JSON.stringify(v):v)+'</dd>').join('')+'</dl>';
const fmt = n=>Number(n||0).toLocaleString('ko-KR');
const actions = (...buttons)=>'<div class="actions">'+buttons.filter(Boolean).join('')+'</div>';
const field = (name,label,type='text',options={})=>({name,label,type,...options});
const select = (name,label,items)=>field(name,label,'select',{items});
const namedOptions = items=>items.map(r=>[r.id,title(r)]);
const optional = {required:false};
const notice = message=>{const t=document.querySelector('#toast');t.textContent=message;t.className='on';clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>t.className='',3200)};
function fileUrl(url){try{const u=new URL(url,location.origin);return u.origin===location.origin&&u.pathname.startsWith('/files/')?esc(u.pathname+u.search):''}catch{return ''}}
async function api(path,payload,requestId){
  const options={credentials:'same-origin',headers:{}};
  if(payload!==undefined){options.method='POST';options.headers={'Content-Type':'application/json','X-CSRF-Token':session.csrfToken||''};options.body=JSON.stringify(payload)}
  if(requestId)options.headers['Idempotency-Key']=requestId;
  let response;
  try{response=await fetch(path,options)}catch(err){
    if(!requestId)throw err;
    response=await fetch(path,options);
  }
  const data=await response.json().catch(()=>({error:'서버 응답을 읽을 수 없습니다.'}));
  if(!response.ok||data.error) throw Error(data.error||'요청을 처리할 수 없습니다.');
  return data;
}
function controls(fields){return fields.map(f=>{
  const attrs=' name="'+esc(f.name)+'" aria-label="'+esc(f.label)+'" '+(f.required===false?'':'required')+(f.min!==undefined?' min="'+esc(f.min)+'"':'')+(f.max!==undefined?' max="'+esc(f.max)+'"':'')+(f.step?' step="'+esc(f.step)+'"':'');
  const v=esc(f.value??'');
  if(f.type==='checkbox')return '<label class="check"><input type="checkbox"'+attrs+(f.value?' checked':'')+'>'+esc(f.label)+'</label>';
  let control=f.type==='textarea'?'<textarea'+attrs+'>'+v+'</textarea>':f.type==='select'?'<select'+attrs+'>'+f.items.map(([k,n])=>opt(k,n,f.value)).join('')+'</select>':'<input type="'+esc(f.type)+'"'+attrs+' value="'+v+'"'+(f.accept?' accept="'+esc(f.accept)+'"':'')+'>';
  return '<label>'+esc(f.label)+control+'</label>';
}).join('')}
function openForm(label,fields,submit,handler){
  modal.innerHTML='<div class="row"><h2>'+esc(label)+'</h2>'+button('close','닫기','',true)+'</div><form class="fields">'+controls(fields)+'<div class="notice" role="alert"></div><button>'+esc(submit)+'</button></form>';
  if(!modal.open)modal.showModal();
  modal.querySelector('form').onsubmit=async e=>{
    e.preventDefault();if(busy)return;
    const form=e.currentTarget, data=Object.fromEntries(new FormData(form));
    for(const f of fields){if(f.type==='checkbox')data[f.name]=form.elements[f.name].checked;if(f.type==='number')data[f.name]=Number(data[f.name])}
    const submitBtn=form.querySelector('button');busy=true;submitBtn.disabled=true;
    try{await handler(data);if(form.isConnected)modal.close()}catch(error){form.querySelector('.notice').textContent=error.message}finally{busy=false;submitBtn.disabled=false}
  };
}
async function reload(){
  state=await api('/api/state');
  if(!product())selected=String(rows('products')[0]?.id||'');
  remember('ykStudioProduct',selected);render();
}
async function mutate(action,payload={}){
  const data=await api('/api/actions/'+action,payload);
  if(action==='create-product'){selected=String(data.item?.id||data.product?.id||data.id||data.record?.id||'')}
  await reload();
  notice(data.job?'작업을 대기열에 등록했습니다.':'저장했습니다.');
  return data;
}
function auth(){
  const setup=Boolean(claimToken)||session.needsSetup;
  app.innerHTML='<div class="auth">'+brand+'<h1>'+(setup?'스튜디오 시작하기':'로그인')+'</h1><p class="lede">'+(setup?'첫 관리자 계정을 만들어 작업 공간을 여세요.':'직원 계정으로 스튜디오에 접속하세요.')+'</p><form class="surface">'+controls([field('name','사용자 이름'),field('password','비밀번호','password')])+'<div class="notice" role="alert"></div><button>'+(setup?'관리자 계정 만들기':'로그인')+'</button></form></div>';
  app.querySelector('form').onsubmit=async e=>{
    e.preventDefault();
    const f=e.currentTarget,b=f.querySelector('button'),payload=Object.fromEntries(new FormData(f));
    b.disabled=true;
    try{
      if(claimToken)payload.token=claimToken;
      await api(claimToken?'/api/claim-admin':setup?'/api/setup':'/api/login',payload);
      claimToken='';
      await start();
    }catch(err){f.querySelector('.notice').textContent=err.message}finally{b.disabled=false}
  };
}
function layout(){
  const m=menus.find(r=>r[0]===page);
  const visibleMenus=menus.filter(([id])=>id!==(role()==='admin'?'agents':'agent-control'));
  const nav=visibleMenus.map(([id,n,icon,g])=>(g?'<div class="group">'+g+'</div>':'')+'<a class="nav '+(page===id?'active':'')+'" href="#'+id+'" '+(page===id?'aria-current="page"':'')+'><span class="icon" aria-hidden="true">'+icon+'</span>'+n+'</a>').join('');
  app.innerHTML='<div class="layout"><button class="veil" aria-label="메뉴 닫기" data-do="menu"></button><aside class="sidebar">'+brand+'<nav aria-label="주 메뉴">'+nav+'</nav><div class="account"><span>'+esc(session.user.name)+' · '+esc(roles[role()]||role())+'</span>'+button('logout','로그아웃','',true)+'</div></aside><div><header class="top">'+button('menu','☰ 메뉴','','mobile').replace('class="secondary"','class="mobile secondary"')+'<span class="crumb">워크스페이스　/　'+m[1]+'</span><select id="product-select" aria-label="작업 상품">'+(rows('products').length?rows('products').map(p=>opt(p.id,title(p),selected)).join(''):'<option>등록된 상품 없음</option>')+'</select></header><main id="main" tabindex="-1"><div class="heading"><div><h1>'+m[1]+'</h1><p class="lede">'+m[4]+'</p></div></div><div id="content"></div></main></div></div>';
}
function dashboard(){
  const path=[['research','자료 등록'],['insights','인사이트 추출'],['plans','광고 기획'],['messages','메시지 편집'],['images','소재 제작'],['reviews','품질 검수']];
  const counts=['sources','insights','plans','messages','assets','reviews'].map(k=>scoped(k).length);
  const next=path[counts.findIndex(v=>!v)]||(scoped('assets').some(a=>a.status==='draft')?path[5]:['learning','성공 전략 학습']);
  return '<section class="hero"><div><h2>'+esc(product()?title(product()):'첫 상품으로 시작하세요')+'</h2><p>'+esc(product()?'현재 작업 상품의 다음 제작 단계로 이동하세요.':'상품 정보를 등록하면 리서치부터 소재 승인까지 한곳에서 진행할 수 있습니다.')+'</p>'+(product()?button('go',next[1],next[0]):canEdit()?button('product','상품 등록'):'')+'</div><div class="art" aria-hidden="true">'+Array.from({length:12},(_,i)=>'<i style="--a:'+i*7+'deg"></i>').join('')+'</div></section><div class="tiles">'+[['research','리서치 자료',counts[0]],['plans','광고 기획',counts[2]],['assets','제작 소재',counts[4]],['reviews','승인 대기',scoped('assets').filter(a=>!['approved','rejected'].includes(a.status)).length]].map(([link,n,v])=>'<a class="tile" href="#'+link+'"><span>'+n+'</span><strong>'+fmt(v)+'</strong></a>').join('')+'</div>'+section('제작 흐름')+'<div class="panel">'+path.map(([id,n],i)=>'<div class="row log"><a href="#'+id+'">'+esc(n)+'</a><span class="meta">'+counts[i]+'건</span></div>').join('')+'</div>'+section('최근 작업')+jobList(4);
}
function jobList(limit){
  return collection(rows('jobs').slice().reverse().slice(0,limit),j=>card(j.title||j.action||j.type||'작업',dl([['진행률',(j.progress??0)+'%'],['오류',j.error]])+'<progress max="100" value="'+esc(j.progress||0)+'"></progress>',canEdit()&&['queued','running'].includes(j.status)?button('cancel-job','중단',j.id,true):canEdit()&&['failed','cancelled'].includes(j.status)?button('retry-job','재시도',j.id,true):'',j.status),'등록된 작업이 없습니다.');
}
function messageTitle(r){return (r.fields||r).headline||title(r)}
function referencePreview(r){
  const media=byId('assets',r.assetId)||byId('uploads',r.mediaId);
  const file=fileUrl(media?.fileUrl||media?.url);
  let html='';
  if(file)html=media.mime==='video/mp4'?'<video class="preview" controls preload="metadata" src="'+file+'"></video>':'<img class="preview" loading="lazy" alt="레퍼런스 이미지" src="'+file+'">';
  try{const url=new URL(r.url);if(['https:','http:'].includes(url.protocol))html+='<a href="'+esc(url.href)+'" target="_blank" rel="noopener noreferrer">출처 열기</a>'}catch{}
  return html;
}
function metricForm(items,values){
  const amounts={impressions:'노출',clicks:'클릭',conversions:'전환',spend:'광고비 (원)',revenue:'매출 (원)',returns:'반품액 (원)',cogs:'판매 원가 (원)'};
  return perform('성과 입력',[{...select('campaignId','캠페인',namedOptions(items)),value:values.campaignId},field('period','측정일','date',{value:values.period}),...Object.entries(amounts).map(([k,n])=>number(k,n,values[k]||0))],'metric.add',{productId:selected});
}
function campaignFields(channel){
  const mapping=channel==='meta'?{pageId:'페이지 ID',adSetId:'광고 세트 ID',creativeId:'기존 크리에이티브 ID',imageHash:'매체 이미지 해시',videoId:'매체 영상 ID'}:{adGroupId:'광고 그룹 ID',imageAssetId:'이미지 애셋 ID',logoAssetId:'로고 애셋 ID',businessName:'광고주 이름',landscapeAssetId:'가로 이미지 애셋 ID',youtubeAssetId:'YouTube 애셋 ID'};
  return [field('finalUrl','랜딩 URL (선택)','url',optional),...Object.entries({accountId:'광고 계정 ID',...mapping}).map(([k,label])=>field(k,label+' (선택)','text',optional))];
}
function reviewGuide(){
  return '<details class="panel"><summary>직원 검수 참고 기준</summary><div class="actions"><a target="_blank" rel="noopener noreferrer" href="https://law.go.kr/LSW/lsLawLinkInfo.do?chrClsCd=010202&amp;lsJoLnkSeq=1012119637">식품표시광고법 제8조</a><a target="_blank" rel="noopener noreferrer" href="https://transparency.meta.com/ko-kr/policies/ad-standards">Meta 광고 규정</a><a target="_blank" rel="noopener noreferrer" href="https://support.google.com/adspolicy/answer/6020955?hl=ko">Google 허위 진술 정책</a></div></details>';
}
function assetCard(r,review=false){
  const url=fileUrl(r.fileUrl), video=r.type==='video';
  const preview=url?(video?'<video class="preview" controls preload="metadata" src="'+url+'"></video>':'<img class="preview" loading="lazy" alt="광고 소재 미리보기" src="'+url+'">'):'';
  const checks=(r.checks?.findings||[]).map(c=>[c.label,({pass:'통과',review:'검토',block:'차단'}[c.status]||c.status)+' · '+c.detail]);
  return card(title(r),preview+dl([['규격',r.width+' × '+r.height],['배경',r.backgroundModel||(r.backgroundProvider==='template'?'기본 템플릿':r.backgroundProvider)],['버전',r.version],['메시지',messageTitle(byId('messages',r.messageId)||{})]])+(review&&r.checks?'<details><summary>품질 검사 결과</summary>'+dl(checks.length?checks:[['근거 수',r.checks.evidenceCount]])+'</details>':''),(url?'<a class="button secondary" href="'+url+'" download>다운로드</a>':'')+(review&&canReview()?button('review','검수 결정',r.id):''),r.status);
}
function researchReport(){
  const r=product()?.research;
  if(!r)return '';
  const links=Object.entries(r.researchLinks||{}).map(([key,value])=>{
    try{const url=new URL(value);if(!['https://www.facebook.com','https://adstransparency.google.com'].includes(url.origin))return '';
      return '<a class="button secondary" target="_blank" rel="noopener noreferrer" href="'+esc(url.href)+'">'+(key==='meta'?'Meta 광고 라이브러리':'Google 광고 투명성 센터')+'</a>'}catch{return ''}
  }).join('');
  return section('자료 분석 결과')+'<div class="panel">'+dl([['가격',r.price],['핵심 소구점',r.usp],['근거 자료',(r.sourceIds||[]).length+'건'],['분석 시각',r.reviewedAt]])+(r.findings||[]).map(f=>para(f.quote)+'<small>'+esc(title(byId('sources',f.sourceId)))+'</small>').join('')+section('광고 라이브러리 직접 검색')+actions(links)+'</div>';
}
function knowledge(){
  const list=rows('knowledge'), kind=r=>r.type||r.category||r.kind||'일반', opts=[...new Set(list.map(kind))];
  const matching=list.filter(r=>(!filter||kind(r)===filter)&&[title(r),r.text,r.description,kind(r)].join(' ').toLowerCase().includes(query.toLowerCase()));
  const pages=Math.max(1,Math.ceil(matching.length/24));knowledgePage=Math.min(knowledgePage,pages-1);
  return actions(canEdit()&&button('knowledge-add','지식 등록'))+'<div class="toolbar"><input id="knowledge-search" aria-label="지식 검색" placeholder="이름 또는 내용 검색" value="'+esc(query)+'"><select id="knowledge-filter" aria-label="지식 분류">'+opt('','모든 분류',filter)+opts.map(k=>opt(k,k,filter)).join('')+'</select></div>'+section('지식 항목 · '+fmt(matching.length))+
    collection(matching.slice(knowledgePage*24,(knowledgePage+1)*24),r=>card(title(r),para(r.description||r.text)+dl([['적용 단계',Array.isArray(r.steps)?r.steps.join(' · '):r.steps],['적용 조건',r.conditions],['근거 인용',r.evidenceQuote],['화면 관찰',r.visualObservation],['공급자',r.provider]]),canReview()&&['candidate','pending'].includes(r.status)?button('knowledge-review','후보 검토',r.id):'',kind(r)),'조건에 맞는 지식이 없습니다.')+
    (pages>1?actions(knowledgePage>0&&button('prev','이전','',true),'<span>'+String(knowledgePage+1)+' / '+pages+'</span>',knowledgePage+1<pages&&button('next','다음','',true)):'');
}
function render(){if(!session.user){auth();return}const scroll=app.querySelector('nav')?.scrollTop||0;layout();app.querySelector('nav').scrollTop=scroll;renderContent()}
function renderContent(){const container=document.querySelector('#content');if(container)container.innerHTML=content()}
function content(){
  const edit=canEdit(), review=canReview(), admin=role()==='admin';
  if(page==='dashboard')return dashboard();
  if(page==='agent-control')return admin?agentCenter():empty('관리자 계정으로 로그인하면 제어 센터를 열 수 있습니다.');
  if(page==='products')return actions(edit&&button('product','상품 등록'))+collection(rows('products'),r=>card(title(r),para(r.description)+dl([['분류',r.category],['주요 고객',r.target],['소구점',r.usp],['가격',r.price]]),button('choose',String(r.id)===selected?'작업 중인 상품':'작업 상품으로 선택',r.id,true),r.category),'등록한 상품이 없습니다. 상품명과 설명을 입력해 시작하세요.');
  if(page==='knowledge')return knowledge();
  if(page==='agents')return section('작업 대기열')+jobList(50)+section('에이전트 역할')+collection(rows('agents'),r=>card(title(r),para(r.description||r.prompt)+dl([['모델',r.model],['버전',r.version]])),'등록된 역할이 없습니다.')+section('최근 실행 기록')+collection([...(state.agent_runs||state.agentRuns||[])].sort((a,b)=>String(b.at||b.createdAt).localeCompare(String(a.at||a.createdAt))).slice(0,50),r=>card(r.role||r.agentId||title(r),dl([['공급자',r.provider],['모델',r.model],['실행 시각',r.at],['시도',r.attempt],['비용',r.cost],['오류',r.error]]),'',r.status),'에이전트 실행 기록이 없습니다.');
  if(page==='settings')return admin?actions(button('settings','운영 설정 변경'),button('staff','직원 추가','',true),button('backup','백업 생성','',true))+section('운영 설정')+'<div class="panel">'+dl([['AI 공급자',state.settings?.provider==='ollama-local'?'로컬 Ollama':'오프라인 규칙'],['광고 예산 상한',state.settings?.budgetCap],['신규 전략 탐색 비율',(state.settings?.explorePercent??30)+'%'],['하루 작업 한도',state.settings?.maxJobsPerDay],['비상 중지',state.settings?.emergencyStop?'켜짐':'꺼짐']])+'</div>'+section('직원 계정')+collection(rows('staff'),r=>card(r.name,para(roles[r.role]||r.role),button('staff-edit','권한 변경',r.id,true),r.active===false?'비활성':'활성'),'직원 목록이 비어 있습니다.')+section('감사 기록')+collection(rows('audit').slice(0,20),r=>card(r.action||title(r),dl([['시각',r.createdAt],['실행자',r.userName||r.userId]])),'작업 기록이 없습니다.'):empty('시스템 설정은 관리자 계정에서 열 수 있습니다.');
  if(!product())return empty('이 메뉴에서 사용할 상품을 먼저 등록하세요.')+actions(button('go','상품 관리로 이동','products',true));
  switch(page){
    case 'research':return actions(edit&&button('source','자료 등록'),edit&&button('research','자료 분석','',true),edit&&button('url','URL 가져오기','',true),edit&&button('upload','이미지 업로드','',true))+researchReport()+collection(scoped('sources'),r=>card(title(r),para(r.text)+dl([['출처',r.url],['등록일',r.createdAt]]),r.origin==='product-record'?para('상품 등록 정보에서 생성'):edit?button('source-edit','자료 수정',r.id,true):'',r.type),'등록된 자료가 없습니다. 고객 리뷰나 상품 설명을 출처와 함께 등록하세요.')+section('첨부 이미지')+collection(scoped('uploads'),r=>card(title(r),'<img class="preview" src="'+fileUrl(r.url)+'" alt="'+esc(title(r))+'">'), '상품 이미지나 로고를 업로드하면 소재 제작에 사용할 수 있습니다.');
    case 'insights':return actions(edit&&button('extract-insights','인사이트 추출'))+collection(scoped('insights').filter(r=>r.status!=='stale'),r=>card(r.type||'고객 인사이트',para(r.text)+dl([['신뢰도',r.confidence],['근거 수',r.evidenceCount],['추출 시각',r.extractedAt],['출처',(r.sourceIds||[]).map(id=>title(byId('sources',id))||id).join(', ')]]),edit?button('insight-edit','인사이트 수정',r.id,true):''),'리서치 자료를 등록한 뒤 인사이트를 추출하세요.');
    case 'references':return actions(edit&&button('reference','레퍼런스 등록'))+collection(rows('references').filter(r=>!r.productId||String(r.productId)===selected),r=>card(title(r),para(r.text)+referencePreview(r)),'등록한 레퍼런스가 없습니다.');
    case 'plans':return actions(edit&&button('plans','광고 기획 생성'))+collection(scoped('plans'),r=>card(title(r),para(r.hypothesis)+'<details><summary>기획 구성 보기</summary>'+dl(Object.entries(r.dimensions||{}).map(([key,value])=>[dimensionNames[key]||key,value]))+'</details>',edit?button('message','메시지 생성',r.id)+button('plan-edit','기획 수정',r.id,true):''),'인사이트와 상품 정보를 반영한 광고 기획을 생성하세요.');
    case 'messages':return actions(edit&&button('message','메시지 생성'))+collection(scoped('messages'),r=>card(messageTitle(r),dl(Object.entries(copyFields).map(([k,n])=>[n,(r.fields||r)[k]])),edit?button('message-edit','문구 편집',r.id)+button('regenerate','요소 재생성',r.id,true):''),'광고 기획을 선택하면 구성 요소별 메시지를 제작할 수 있습니다.');
    case 'images':case 'videos':case 'assets':return actions(edit&&page!=='assets'&&button('render',page==='videos'?'영상 제작':'이미지 제작'))+collection(scoped('assets').filter(r=>page==='assets'||r.type===(page==='videos'?'video':'image')),r=>assetCard(r),'제작된 소재가 없습니다. 메시지를 선택하고 제작 규격을 지정하세요.');
    case 'reviews':return reviewGuide()+collection(scoped('assets'),r=>assetCard(r,true),'검수할 소재가 없습니다.')+section('검수 이력')+collection(scoped('reviews'),r=>card(r.decision||r.status,para(r.note)+dl([['소재',r.assetId],['시각',r.createdAt]])),'검수 이력이 없습니다.');
    case 'meta':case 'google':return '<div class="panel">'+pill('모의 운영')+para('등록 데이터를 생성해 검증합니다. 실제 광고비 지출은 비활성 상태입니다.')+'</div>'+actions(review&&button('campaign','광고 등록 데이터 생성'))+collection(scoped('campaigns').filter(r=>r.channel===page),r=>card(title(r),dl([['예산',fmt(r.budget)],['소재',r.assetId],['광고 ID',r.adId],['등록 정보',r.registration?.ready?'준비 완료':(r.registration?.missing||[]).join(', ')]]),button('campaign-detail','등록 데이터 보기',r.id,true)+(review?button('campaign-configure','등록 정보 보완',r.id,true)+button('campaign-validate','매체 API 검증',r.id,true):''),r.status),'이 매체에 준비한 광고가 없습니다.');
    case 'metrics':return actions((review||edit)&&button('metric','성과 입력'),review&&button('remote-metric','매체 실적 조회','',true))+collection(scoped('metrics'),r=>card(r.period||'성과 기록',dl(Object.entries({impressions:'노출',clicks:'클릭',conversions:'전환',spend:'광고비',revenue:'매출',returns:'반품액',cogs:'판매 원가',ctr:'CTR',cpc:'CPC',cvr:'CVR',cpa:'CPA',roas:'ROAS',contribution:'공헌이익',contributionProfit:'공헌이익'}).map(([k,n])=>[n,r[k]]))),'입력한 성과 데이터가 없습니다.');
    case 'learning':return actions(edit&&button('learn','성과 기반 학습'),edit&&scoped('learning').length&&button('plans','후속 기획 생성','',true))+collection(scoped('learning'),r=>card(title(r),para(r.summary||r.reason||r.text)+dl([['검토 기획',Object.keys(r.observations||{}).length],['성공 기획',(r.winners||[]).length]])+(r.winners||[]).map(w=>'<details><summary>'+esc(title(byId('plans',w.planId)))+'</summary>'+dl([['공헌이익',fmt(w.contribution)+'원'],['노출',fmt(w.impressions)],...Object.entries(w.dimensions||{}).map(([k,v])=>[dimensionNames[k]||k,v])])+'</details>').join(''),'',r.status),'성과 기록이 쌓이면 전략별 학습 결과를 확인할 수 있습니다.');
  }return '';
}
const kinds={approaches:'접근 유형',methods:'방법론',psychology:'소비자 심리',motives:'구매 동기',barriers:'구매 장벽',awareness:'인지 단계',situations:'사용 상황',appeals:'소구점',hooks:'후킹',structures:'메시지 구조',ctas:'행동 유도',images:'이미지 표현',videos:'영상 표현',designs:'디자인',storyboards:'스토리보드',references:'레퍼런스'};
const dimensionNames={target:'타깃 고객',insight:'인사이트',motive:'구매 동기',usp:'상품 소구점',approach:'접근 유형',method:'방법론',psychology:'심리 기제',hook:'후킹',structure:'메시지 구조',expression:'표현 방식',design:'디자인',cta:'행동 유도',awareness:'인지 단계',situation:'사용 상황'};
function info(name,html){modal.innerHTML='<div class="row"><h2>'+esc(name)+'</h2>'+button('close','닫기','',true)+'</div><div class="surface">'+html+'</div>';if(!modal.open)modal.showModal()}
function perform(label,fields,action,base={},transform=d=>d,submit='저장'){
  openForm(label,fields,submit,d=>mutate(action,{...base,...transform(d)}))
}
function requireItems(list,text){if(!list.length){info('먼저 준비할 작업',para(text));return false}return true}
const yes=field('rightsConfirmed','자료의 수집 및 사용 권한을 확인했습니다.','checkbox');
const number=(name,label,value=0,max)=>field(name,label,'number',{min:0,value,max});
function handle(action,id){
  if(action.startsWith('agent:'))return agentAction(action.slice(6),id);
  const pid={productId:selected};
  const obj=(key)=>byId(key,id)||{};
  if(action==='menu'){document.querySelector('.layout').classList.toggle('open');return}
  if(action==='close'){modal.close();return}
  if(action==='go'){location.hash=id;return}
  if(action==='choose'){selected=String(id);remember('ykStudioProduct',selected);location.hash='dashboard';render();return}
  if(action==='prev'||action==='next'){knowledgePage+=action==='next'?1:-1;renderContent();return}
  if(action==='logout')return api('/api/logout',{}).then(start);
  if(action==='product')return perform('상품 등록',[field('title','상품명'),field('category','상품 분류'),field('description','상품 설명','textarea'),field('target','주요 고객','text',optional),field('usp','핵심 소구점','textarea',optional),field('price','가격','text',optional),field('url','상품 URL','url',optional)],'create-product');
  if(action==='source')return perform('자료 등록',[field('title','자료명'),select('type','자료 유형',[['product','상품 설명'],['review','고객 리뷰'],['keyword','검색어'],['competitor','경쟁사 자료'],['inquiry','고객 문의'],['market','시장 조사']]),field('text','근거 내용','textarea'),field('url','출처 URL','url',optional),yes],'add-source',pid);
  if(action==='source-edit'){const r=obj('sources');return perform('자료 수정',[field('title','자료명','text',{value:r.title}),field('text','근거 내용','textarea',{value:r.text})],'edit-source',{...pid,id})}
  if(action==='url')return perform('URL 가져오기',[field('url','공개 자료 URL','url'),yes],'import-url',pid,d=>d,'가져오기');
  if(action==='upload')return openForm('파일 업로드',[field('file','자료 이미지 · PNG 또는 JPEG (5 MiB 이하)','file',{accept:'image/png,image/jpeg'}),yes],'업로드',async d=>{
    if(d.file.size>5*1024*1024)throw Error('5 MiB 이하 파일을 선택하세요.');
    const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(Error('파일을 읽을 수 없습니다.'));reader.readAsDataURL(d.file)});
    const metadata={...pid,filename:d.file.name,rightsConfirmed:d.rightsConfirmed};
    if(data.length<3750000){await mutate('upload-file',{...metadata,data});return}
    const uploadId=crypto.randomUUID(),partLength=2*1024*1024;
    for(let offset=0;offset<data.length;offset+=partLength){
      await api('/api/upload-part',{...metadata,uploadId,size:d.file.size,index:offset/partLength,data:data.slice(offset,offset+partLength)});
    }
    await api('/api/upload-finish',{uploadId});
    await reload();
    notice('저장했습니다.');
  });
  if(action==='reference')return perform('레퍼런스 등록',[field('title','레퍼런스명'),field('text','관찰한 마케팅 방식','textarea'),{...select('assetId','제작 소재',[['','선택 안 함'],...namedOptions(scoped('assets'))]),required:false},select('mediaType','자료 형식',[['link','링크 또는 관찰 기록'],['image','이미지'],['video','영상']]),field('url','출처 URL','url',optional),{...select('mediaId','첨부 자료',[['','선택 안 함'],...namedOptions(scoped('uploads'))]),required:false},yes],'add-reference',pid);
  if(action==='research')return perform('자료 분석',[select('type','추가 URL 자료 유형',[['market','시장 조사'],['competitor','경쟁사 자료'],['review','고객 리뷰'],['keyword','검색어']]),field('urls','추가로 조사할 공개 URL (한 줄에 하나, 최대 5개)','textarea',optional),field('rights','추가 URL의 수집 및 사용 권한을 확인했습니다.','checkbox',optional)],'research',pid,d=>{
    const urls=d.urls.trim().split(/\s+/).filter(Boolean);
    if(urls.length>5||urls.length&&!d.rights)throw Error('추가 URL은 5개 이하로 입력하고 자료 사용 권한을 확인하세요.');
    return {seeds:urls.map(url=>({url,type:d.type,rightsConfirmed:true}))};
  });
  if(['extract-insights','learn'].includes(action))return mutate(action,pid);
  if(action==='insight-edit')return perform('인사이트 수정',[field('text','인사이트 내용','textarea',{value:obj('insights').text})],'edit-insight',{...pid,id});
  if(action==='knowledge-add')return perform('지식 등록',[select('type','지식 분류',Object.entries(kinds)),field('title','항목명'),field('text','설명','textarea')],'add-knowledge');
  if(action==='knowledge-review')return perform('지식 후보 검토',[field('title','항목명','text',{value:title(obj('knowledge'))}),field('text','설명','textarea',{value:obj('knowledge').text}),select('status','검토 결정',[['approved','승인'],['rejected','반려']])],'review-knowledge',{id});
  if(action==='plans')return perform('광고 기획 생성',[field('count','생성할 기획 수','number',{min:1,max:40,value:10})],'generate-plans',pid,d=>d,'생성');
  if(action==='plan-edit')return perform('기획 수정',[field('title','기획 제목','text',{value:title(obj('plans'))})],'edit-plan',{...pid,id});
  if(action==='message'){const items=scoped('plans');if(requireItems(items,'광고 전략 및 기획에서 기획을 먼저 생성하세요.'))return perform('메시지 생성',[{...select('planId','광고 기획',namedOptions(items)),value:id}],'generate-message',pid,d=>d,'생성');return}
  if(action==='message-edit'){const r=obj('messages'),v=r.fields||r;return perform('문구 편집',Object.entries(copyFields).map(([k,n])=>field(k,n,'textarea',{value:v[k],required:false})),'edit-message',{...pid,messageId:id},d=>({fields:d}))}
  if(action==='regenerate'){const r=obj('messages');return perform('요소 재생성',[select('field','메시지 요소',Object.entries(copyFields))],'generate-message',{...pid,messageId:id,planId:r.planId},d=>d,'재생성')}
  if(action==='render'){
    const items=scoped('messages'),video=page==='videos',uploads=scoped('uploads');
    if(!requireItems(items,'메시지 생성에서 광고 문구를 먼저 생성하세요.'))return;
    const imageOptions=[['','선택 안 함'],...namedOptions(uploads.filter(r=>r.mime?.startsWith('image/')))];
    const styles=video?[['short','숏폼'],['ugc','UGC형'],['demo','제품 시연'],['story','스토리텔링']]:[['banner','배너'],['comparison','제품 비교표'],['cards','카드뉴스 3장']];
    const fields=[select('messageId','사용할 메시지',items.map(r=>[r.id,messageTitle(r)])),select('format','제작 규격',[['square','정사각형 · 1:1'],['portrait','세로형 · 9:16'],['landscape','가로형 · 16:9'],['all','전체 3개 규격 일괄 제작']]),select('style','표현 방식',styles),{...select('imageId','상품 이미지',imageOptions),required:false},{...select('logoId','브랜드 로고',imageOptions),required:false}];
    if(state.settings?.backgroundProvider==='stable-diffusion-local')fields.push(field('generateBackground','로컬 AI로 배경 생성','checkbox',optional));
    if(video)fields.push(field('bgm','배경음 포함','checkbox',optional),field('narration','나레이션 포함','checkbox',optional));
    return perform(video?'영상 제작':'이미지 제작',fields,'asset.render',{...pid,type:video?'video':'image'},d=>d.format==='all'?{...d,formats:['square','portrait','landscape']}:d,'제작 시작');
  }
  if(action==='review')return perform('검수 결정',[select('decision','결정',[['approved','승인'],['rejected','반려']]),field('note','검수 의견','textarea'),field('rightsConfirmed','저작권과 사용 권한 확인','checkbox',optional),field('policyConfirmed','상품 근거 및 매체 정책 확인','checkbox',optional)],'review.decide',{assetId:id});
  if(action==='campaign'){
    const options=scoped('assets').filter(r=>r.status==='approved');
    if(!requireItems(options,'품질 검수 및 승인에서 승인된 소재를 준비하세요.'))return;
    return perform('광고 등록 데이터 생성',[field('title','캠페인 이름'),select('assetId','승인 소재',namedOptions(options)),number('budget','예산 (원)',10000),...campaignFields(page)],'campaign.prepare',{...pid,channel:page,requestId:crypto.randomUUID()},d=>d,'모의 등록');
  }
  if(action==='campaign-configure')return perform('매체 등록 정보 보완',campaignFields(page),'campaign.configure',{campaignId:id},d=>Object.fromEntries(Object.entries(d).filter(([,v])=>v)));
  if(action==='campaign-detail')return info('등록 데이터','<pre>'+esc(JSON.stringify(obj('campaigns'),null,2))+'</pre>');
  if(action==='campaign-validate')return perform('매체 API 등록 형식 검증',[field('confirm','연결된 매체 계정에 검증 요청 보내기','checkbox')],'campaign.validate',{campaignId:id});
  if(action==='remote-metric'){
    const items=scoped('campaigns');if(!requireItems(items,'캠페인 등록 데이터를 먼저 준비하세요.'))return;
    return openForm('매체 실적 조회',[select('campaignId','캠페인',namedOptions(items)),field('externalAdId','매체 광고 ID'),field('period','측정일','date')],'조회',async d=>{
      const result=await mutate('metric.fetch',d);
      metricForm(items,{...d,...result.metrics});
    });
  }
  if(action==='metric'){
    const items=scoped('campaigns');if(!requireItems(items,'Meta 또는 Google 광고 운영에서 캠페인 데이터를 먼저 생성하세요.'))return;
    return metricForm(items,{});
  }
  if(action==='settings'){const s=state.settings||{};return perform('운영 설정 변경',[{...select('provider','AI 공급자',[['offline','오프라인 규칙'],['ollama-local','로컬 Ollama']]),value:s.provider||'offline'},number('budgetCap','광고 예산 상한 (원)',s.budgetCap),number('explorePercent','신규 전략 탐색 비율 (%)',s.explorePercent??30,100),number('maxJobsPerDay','하루 작업 한도',s.maxJobsPerDay??100),field('emergencyStop','비상 중지','checkbox',{value:s.emergencyStop,required:false})],'save-settings')}
  if(action==='staff')return perform('직원 추가',[field('name','사용자 이름'),field('password','초기 비밀번호','password'),select('role','권한',Object.entries(roles).reverse())],'create-staff');
  if(action==='staff-edit'){const r=obj('staff');return perform('직원 권한 변경',[{...select('role','권한',Object.entries(roles)),value:r.role},field('active','계정 활성화','checkbox',{value:r.active!==false,required:false})],'update-staff',{id})}
  if(action==='backup')return mutate('backup').then(r=>{const url=String(r.url||'');if(/^\/backups\/[\w.-]+\.zip$/.test(url))info('백업 생성 완료','<a class="button" href="'+esc(url)+'" download>백업 다운로드</a>')});
  if(['cancel-job','retry-job'].includes(action))return mutate(action,{id});
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-do]');if(!b||b.disabled)return;
  b.disabled=true;
  try{await handle(b.dataset.do,b.dataset.id)}catch(err){info('요청을 완료할 수 없습니다.',para(err.message))}finally{b.disabled=false}
});
document.addEventListener('change',e=>{
  if(e.target.id==='product-select'){selected=e.target.value;remember('ykStudioProduct',selected);render()}
  if(e.target.id==='knowledge-filter'){filter=e.target.value;knowledgePage=0;renderContent()}
});
document.addEventListener('input',e=>{if(e.target.id==='knowledge-search'){query=e.target.value;knowledgePage=0;renderContent();const i=document.querySelector('#knowledge-search');i.focus();i.setSelectionRange(query.length,query.length)}});
function navigate(){const hash=location.hash.slice(1)||stored('ykStudioPage');page=menus.some(r=>r[0]===hash)?hash:'dashboard';remember('ykStudioPage',page);if(session.user){render();window.scrollTo(0,0)}}
window.addEventListener('hashchange',navigate);
async function start(){
  resetCenter();
  clearInterval(poll);
  try{
    session=await api('/api/session');
    if(!session.user){auth();return}
    claimToken='';
    selected=stored('ykStudioProduct');const hash=location.hash.slice(1)||stored('ykStudioPage');page=menus.some(r=>r[0]===hash)?hash:'dashboard';
    await reload();
    poll=setInterval(async()=>{if(loading||busy||modal.open||document.hidden||!rows('jobs').some(j=>['queued','running'].includes(j.status)))return;loading=true;try{await reload()}catch(err){notice(err.message)}finally{loading=false}},1800);
  }catch(err){app.innerHTML='<div class="auth">'+brand+empty(err.message)+button('refresh','다시 연결')+'</div>';app.querySelector('button').onclick=start}
}
start();
