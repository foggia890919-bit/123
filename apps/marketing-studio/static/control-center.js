'use strict';

const center = {data:null, error:'', loading:false, selected:'', tab:'agents', timer:null, generation:0};
const freshHistory=()=>({cursors:[null],index:0,agentId:'',runs:[],next:null});
let runHistory=freshHistory(), historyRequest=0;
const pendingAgentRequests=new Set();
const formRequests=new WeakMap();
const centerTabs = {agents:'에이전트', pipeline:'파이프라인', runs:'실행 기록', compare:'버전 비교'};
const runLabels = {queued:'대기',running:'실행 중',succeeded:'성공',cached:'캐시 사용',blocked:'차단',failed:'실패',cancelled:'취소'};
const definitionLabels = {
  name:'에이전트 이름', role:'역할', prompt:'프롬프트', provider:'공급자', model:'모델', dependencies:'선행 에이전트',
  tools:'허용 도구', knowledge:'참조 지식', permissions:'권한', inputSchema:'입력 스키마',
  outputSchema:'출력 스키마', criteria:'품질 기준', scheduleInput:'예약 실행 입력', enabled:'활성화',
  scheduleMinutes:'실행 주기(분, 0은 수동)', maxAttempts:'최대 시도 횟수',
  maxInputTokens:'입력 토큰 한도', maxOutputTokens:'출력 토큰 한도', maxCostMicros:'1회 비용 한도(1,000,000 = 1 USD)',
  maxDailyCostMicros:'일별 비용 한도(UTC, 1,000,000 = 1 USD)'
};
const agentButton = (act,label,id='',secondary=true)=>button('agent:'+act,label,id,secondary);
const measured = v=>v==null?'미측정':typeof v==='object'?JSON.stringify(v):String(v);
const usd = v=>v==null?'미측정':'$'+(Number(v)/1e6).toLocaleString('en-US',{maximumFractionDigits:6});
const jsonBlock = v=>'<pre class="agent-json">'+esc(v==null?'기록 없음':JSON.stringify(v,null,2))+'</pre>';
const agentName = id=>center.data?.agents?.find(a=>a.id===id)?.name||id;

function resetCenter(){
  runHistory=freshHistory();historyRequest++;
  clearTimeout(center.timer);
  Object.assign(center,{data:null,error:'',loading:false,selected:'',tab:'agents',generation:center.generation+1});
}
function scheduleCenter(){
  clearTimeout(center.timer);
  center.timer=setTimeout(()=>{if(page==='agent-control'&&role()==='admin'){
    if(modal.open||document.hidden||busy)scheduleCenter();else refreshCenter();
  }},8000);
}
async function refreshCenter(){
  if(center.loading)return;
  const generation=center.generation;
  center.loading=true;
  try{
    const data=await api('/api/agent-control');
    if(generation!==center.generation)return;
    center.data=data;center.error='';
    if(center.tab==='runs'&&data.available)await loadRunPage(runHistory.index,runHistory.agentId,false);
  }catch(err){
    if(generation!==center.generation)return;
    center.error=err.message;center.data=null;
  }finally{
    if(generation===center.generation){
      center.loading=false;
      if(page==='agent-control'&&role()==='admin'){
        const scroll=document.querySelector('.pipeline-scroll')?.scrollLeft||0;
        const listOpen=document.querySelector('.pipeline-list')?.open;
        const focusId=document.activeElement?.closest('.pipeline-node')?.dataset.id;
        renderContent();
        const graph=document.querySelector('.pipeline-scroll');
        if(graph){
          graph.scrollLeft=scroll;
          document.querySelector('.pipeline-list').open=Boolean(listOpen);
          if(focusId)graph.querySelector('[data-id="'+CSS.escape(focusId)+'"]')?.focus({preventScroll:true});
        }
        scheduleCenter();
      }
    }
  }
}
function agentCenter(){
  if(!center.data&&!center.error){
    if(!center.loading)refreshCenter();
    return empty('제어 센터에 연결하는 중입니다.');
  }
  scheduleCenter();
  const nav='<div class="actions agent-tabs">'+Object.entries(centerTabs).map(([k,v])=>agentButton('tab',v,k,k!==center.tab)).join('')+
    agentButton('refresh','새로고침')+'<a href="#agents" class="button secondary">기존 작업 기록</a></div>';
  if(center.error)return nav+empty('제어 센터 조회 실패 · '+center.error);
  const data=center.data, agents=[...(data.agents||[])].sort((a,b)=>Number(b.id==='director')-Number(a.id==='director')), current=agents.find(a=>a.id===center.selected)||agents[0];
  const offline=data.available===false||data.storageAvailable===false||data.database?.available===false;
  const banner=offline?empty('실행 DB 미연결 · '+(data.reason||'실행 기록과 설정을 조회할 수 없습니다.')):'';
  if(center.tab==='pipeline')return nav+banner+pipelinePanel(agents,data.edges||[],offline);
  if(center.tab==='runs')return nav+banner+section('누적 실행 현황')+
    (offline?empty('집계 확인 불가'):'<div class="panel">'+dl(Object.entries(runLabels).map(([k,v])=>[v,data.counts?.[k]??0]))+aggregateMetrics(data.totals)+'</div>')+
    section('실행 기록')+(offline?'':historyPanel(agents));
  if(center.tab==='compare')return nav+banner+comparisonPanel(data);
  if(!current)return nav+banner+empty('등록된 에이전트가 없습니다.');
  const list=agents.map(a=>{
    const live=(data.runs||[]).find(r=>r.agentId===a.id&&['running','queued'].includes(r.status));
    const stateText=[live&&runLabels[live.status],connection(a,offline)].filter(Boolean).join(' · ');
    return '<button type="button" data-do="agent:select" data-id="'+esc(a.id)+'" aria-pressed="'+(a.id===current.id)+'" class="agent-choice"><strong>'+esc(a.name||a.id)+'</strong><small>'+esc(stateText)+'</small></button>';
  }).join('');
  return nav+banner+'<div class="agent-columns"><section><h2>에이전트 '+agents.length+'개</h2><div class="agent-roster">'+list+'</div></section><section class="agent-detail" aria-label="선택한 에이전트">'+agentDetail(current,offline)+'</section></div>';
}
function pipelineLayout(agents,edges){
  const levels=new Map(), lanes=[], byId=new Map(agents.map(a=>[a.id,a]));
  const parents=new Map(agents.map(a=>[a.id,[]]));
  const links=edges.filter(e=>byId.has(e.from)&&byId.has(e.to));
  for(const edge of links)parents.get(edge.to).push(edge.from);
  while(levels.size<agents.length){
    const ready=agents.filter(a=>!levels.has(a.id)&&parents.get(a.id).every(id=>levels.has(id)));
    if(!ready.length)break;
    const layer=lanes.length;
    lanes.push(ready.map(a=>a.id));
    for(const agent of ready)levels.set(agent.id,layer);
  }
  if(levels.size!==agents.length)return null;
  const routes=links.map(edge=>{
    const path=[edge.from];
    for(let l=levels.get(edge.from)+1;l<levels.get(edge.to);l++){
      const waypoint=Symbol();
      lanes[l].push(waypoint);
      path.push(waypoint);
    }
    return {edge,path:[...path,edge.to]};
  });
  const sourcePoints=new Map();
  for(const {path} of routes){
    for(let i=1;i<path.length;i++){
      if(!sourcePoints.has(path[i]))sourcePoints.set(path[i],[]);
      sourcePoints.get(path[i]).push(path[i-1]);
    }
  }
  // Intermediate waypoints reserve a clear lane for edges spanning multiple levels.
  const positions=new Map(), width=Math.max(320,...lanes.map(row=>row.length*152+28));
  for(const [level,row] of lanes.entries()){
    const parentX=id=>{
      const points=sourcePoints.get(id)||[];
      return points.length?points.reduce((sum,p)=>sum+positions.get(p).x,0)/points.length:width/2;
    };
    row.sort((a,b)=>parentX(a)-parentX(b));
    row.forEach((id,column)=>positions.set(id,{x:width/2+(column-(row.length-1)/2)*152,y:38+level*85}));
  }
  return {positions,routes,width,height:(lanes.length-1)*85+76};
}
function pipelinePanel(agents,edges,offline){
  const list='<details class="pipeline-list"><summary>선행 관계 목록</summary>'+collection(agents,a=>{
    const upstream=edges.filter(e=>e.to===a.id);
    return card(a.name,upstream.length?para('선행 단계')+actions(...upstream.map(e=>agentButton('select',agentName(e.from),e.from))):para(offline?'연결 정보 없음':'시작 단계'),agentButton('select','단계 설정 열기',a.id));
  },'등록된 관계가 없습니다.')+'</details>';
  if(offline||!agents.length)return section('업무 파이프라인')+empty('그래프를 표시할 연결 정보가 없습니다.')+list;
  const layout=pipelineLayout(agents,edges);
  if(!layout)return section('업무 파이프라인')+empty('선행 관계에 순환이 있어 순서를 표시할 수 없습니다.')+list;
  const {positions,routes,width,height}=layout, selected=center.selected;
  const paths=routes.map(({edge,path})=>{
    const first=positions.get(path[0]);
    let x=first.x,y=first.y+20,d='M '+x+' '+y;
    for(let i=1;i<path.length;i++){
      const p=positions.get(path[i]),endY=p.y-(i===path.length-1?23:0), mid=(endY+y)/2;
      d+=' C '+x+' '+mid+' '+p.x+' '+mid+' '+p.x+' '+endY;
      x=p.x;y=endY;
    }
    const active=edge.from===selected||edge.to===selected;
    return '<path class="pipeline-edge'+(active?' highlighted':'')+'" data-from="'+esc(edge.from)+'" data-to="'+esc(edge.to)+'" d="'+d+'" marker-end="url(#pipeline-arrow'+(active?'-active':'')+')" />';
  }).join('');
  const marker=(suffix,color)=>'<marker id="pipeline-arrow'+suffix+'" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="'+color+'"/></marker>';
  const nodes=agents.map(a=>{
    const p=positions.get(a.id);
    return '<button type="button" class="pipeline-node'+(a.id===selected?' selected':'')+'" data-do="agent:select" data-id="'+esc(a.id)+'" style="left:'+p.x+'px;top:'+p.y+'px" aria-label="'+esc(a.name+' 설정 열기')+'">'+esc(a.name)+'</button>';
  }).join('');
  return section('업무 파이프라인')+para('화살표는 실행 순서를 나타냅니다. 에이전트를 선택하면 설정을 열 수 있습니다.')+
    '<div class="pipeline-scroll" tabindex="0" role="region" aria-label="업무 파이프라인 연결도"><div class="pipeline-board" style="width:'+width+'px;height:'+height+'px"><svg aria-hidden="true" width="'+width+'" height="'+height+'"><defs>'+marker('','#7d9387')+marker('-active','#216743')+'</defs>'+paths+'</svg>'+nodes+'</div></div>'+list;
}
function connection(a,offline){
  if(offline)return '실행 DB 미연결';
  if(a.enabled===false)return '비활성';
  if(a.ready&&a.connected===false)return a.provider==='local-rules'?'로컬 도구 · 모델 미연결':'실행 준비 · 연결 미확인';
  if(a.connected===false)return '공급자 미연결';
  if(a.connected===true)return '연결됨';
  return '연결 상태 미확인';
}
function aggregateMetrics(metrics){
  if(!metrics)return '';
  const unknown=(total,count)=>measured(total)+(count?' · 미측정 '+count+'건':'');
  return dl([['생성된 결과',measured(metrics.resultCount)],['결과 크기(바이트)',measured(metrics.resultBytes)],
    ['입력 토큰 합계',unknown(metrics.inputTokens,metrics.unknownInputTokens)],['출력 토큰 합계',unknown(metrics.outputTokens,metrics.unknownOutputTokens)],
    ['기록 비용 합계(USD)',unknown(usd(metrics.costMicros),metrics.unknownCostMicros)]]);
}
function agentDetail(a,offline){
  const runs=(center.data.runs||[]).filter(r=>r.agentId===a.id);
  const fields=Object.entries(definitionLabels).filter(([k])=>a[k]!==undefined&&k!=='enabled');
  const live=runs.find(r=>['running','queued'].includes(r.status));
  const summary=dl([['상태',connection(a,offline)],['실행 상태 (최근 200건)',live?runLabels[live.status]:offline?'확인 불가':'최근 기록에 대기·실행 중인 작업 없음'],['연결 정보',a.reason],['현재 버전 마지막 모델 성공',a.lastModelSuccessAt||'기록 없음'],['설정 버전',a.version],['누적 실행',measured(a.runCount)],['공급자',a.provider],['모델',a.model]]);
  const versions=(center.data.versions||[]).filter(v=>v.agentId===a.id);
  return section(a.name||a.id)+ '<div class="panel">'+para(a.description)+summary+(offline?'':aggregateMetrics(a))+actions(
    !offline&&agentButton('edit','설정 변경',a.id),!offline&&a.enabled!==false&&a.ready&&agentButton('run','수동 실행',a.id,false)
  )+'</div>'+section('역할 및 실행 설정')+'<div class="panel">'+fields.map(([k,label])=>'<div class="log"><strong>'+esc(label)+'</strong>'+
    (typeof a[k]==='object'?jsonBlock(a[k]):para(String(a[k])))+'</div>').join('')+'</div>'+
    section('설정 변경 이력')+collection(versions,v=>card('버전 '+v.version,dl([['변경 시각',v.createdAt],['변경자',v.actor]])+'<details><summary>저장된 설정</summary>'+jsonBlock(v.settings)+'</details>'),'저장된 버전이 없습니다.');
}
async function loadRunPage(index,agentId,redraw=true){
  const request=++historyRequest, cursors=agentId===runHistory.agentId?[...runHistory.cursors]:[null];
  const payload=agentId?{agentId}:{};
  if(cursors[index])payload.cursor=cursors[index];
  const result=await api('/api/agent-control/history',payload);
  if(request!==historyRequest||center.tab!=='runs')return;
  cursors.splice(index+1);
  if(result.nextCursor)cursors.push(result.nextCursor);
  runHistory={agentId,index,cursors,runs:result.runs||[],next:result.nextCursor};
  if(redraw&&page==='agent-control')renderContent();
}
function historyPanel(agents){
  return '<label>기록의 에이전트 <select id="agent-history-filter">'+opt('','모든 에이전트',runHistory.agentId)+agents.map(a=>opt(a.id,a.name,runHistory.agentId)).join('')+'</select></label>'+
    actions(runHistory.index>0&&agentButton('prev','이전 페이지'),'<span>페이지 '+(runHistory.index+1)+'</span>',runHistory.next&&agentButton('next','다음 페이지'))+
    collection(runHistory.runs,runCard,'표시할 실행 기록이 없습니다.');
}
document.addEventListener('change',e=>{
  if(e.target.id==='agent-history-filter')loadRunPage(0,e.target.value).catch(err=>{notice(err.message);renderContent()});
});
function runCard(r){
  const ops=[agentButton('detail','입출력 및 상세 기록',r.id)];
  if(['queued','running'].includes(r.status))ops.push(agentButton('cancel','워크플로 전체 취소',r.id));
  if(['failed','cancelled','blocked'].includes(r.status))ops.push(agentButton('retry','재시도',r.id));
  return card(agentName(r.agentId),dl([['실행 시각',r.createdAt],['버전',r.version],['시도',r.attempt],['입력 토큰',measured(r.inputTokens)],['출력 토큰',measured(r.outputTokens)],['비용(USD)',usd(r.costMicros)],['사유',r.reason]]),ops.join(''),runLabels[r.status]||r.status);
}
function comparisonPanel(data){
  return section('설정 버전 변경 전후')+collection(data.comparisons||[],c=>card(agentName(c.agentId),
    [ ['변경 전',c.before],['변경 후',c.after] ].map(([label,r])=>'<h4>'+label+'</h4>'+(r?
      dl([['설정 버전',r.version],['공통 입력 표본',c.sampleCount??1],['공급자',r.provider],['모델',r.model],['프롬프트',r.prompt],['평균 품질',measured(r.avgQuality)],['평균 입력 토큰',measured(r.avgInputTokens)],['평균 출력 토큰',measured(r.avgOutputTokens)],['평균 비용(USD)',usd(r.avgCostMicros)],['평균 처리 시간(ms)',measured(r.avgDurationMs)]])+'<details><summary>대표 실행의 출력 JSON</summary>'+jsonBlock(r.output)+'</details>':para('비교 가능한 표본 없음'))).join('')),
    '같은 입력으로 서로 다른 설정 버전에서 성공한 실행이 쌓이면 비교할 수 있습니다.');
}
function editAgent(a){
  const fields=Object.entries(definitionLabels).filter(([k])=>a[k]!==undefined).map(([k,label])=>{
    const v=a[k], type=typeof v;
    if(k==='provider')return {...select(k,label,[['local-rules','로컬 규칙'],['ollama-local','로컬 Ollama'],['llama-cpp-local','로컬 llama.cpp'],['gemini','Google Gemini'],['unconfigured','미연결']]),value:v};
    if(type==='boolean')return field(k,label,'checkbox',{value:v,required:false});
    if(type==='number')return field(k,label,'number',{value:v,min:0,step:1});
    if(type==='object')return field(k,label+' (JSON)','textarea',{value:JSON.stringify(v,null,2)});
    return field(k,label,k==='prompt'?'textarea':'text',{value:v,required:false});
  });
  openForm((a.name||a.id)+' 설정',fields,'새 버전 저장',async values=>{
    for(const k of Object.keys(values))if(a[k]!==null&&typeof a[k]==='object')values[k]=parseAgentJson(values[k],definitionLabels[k]);
    await centerMutation('save',{...values,agentId:a.id,version:a.version});
  });
}
function parseAgentJson(raw,label){
  try{return JSON.parse(raw)}catch{throw Error(label+'에 올바른 JSON을 입력하세요.')}
}
async function centerMutation(action,payload){
  const signature=JSON.stringify([action,payload]);
  if(pendingAgentRequests.has(signature))return;
  pendingAgentRequests.add(signature);
  const form=modal.open&&modal.querySelector('form'), previous=form&&formRequests.get(form);
  const key=previous?.signature===signature?previous.key:crypto.randomUUID();
  if(form)formRequests.set(form,{signature,key});
  try{
    await api('/api/agent-control/'+action,payload,key);
    if(form)formRequests.delete(form);
    await refreshCenter();
    notice('요청을 반영했습니다.');
  }finally{pendingAgentRequests.delete(signature)}
}
function agentAction(action,id){
  if(role()!=='admin')return;
  if(action==='refresh')return refreshCenter();
  if(action==='tab'){
    center.tab=id;renderContent();
    const graph=document.querySelector('.pipeline-scroll');
    if(graph)graph.scrollLeft=(graph.scrollWidth-graph.clientWidth)/2;
    if(id==='runs'&&center.data?.available)return loadRunPage(0,runHistory.agentId);
    return;
  }
  if(action==='next'&&runHistory.next)return loadRunPage(runHistory.index+1,runHistory.agentId);
  if(action==='prev'&&runHistory.index>0)return loadRunPage(runHistory.index-1,runHistory.agentId);
  if(action==='select'){center.selected=id;center.tab='agents';renderContent();document.querySelector('.agent-detail')?.scrollIntoView({block:'nearest'});return}
  const a=center.data?.agents?.find(item=>item.id===id), r=runHistory.runs.find(item=>item.id===id)||center.data?.runs?.find(item=>item.id===id);
  if(action==='edit'&&a)return editAgent(a);
  if(action==='run'&&a){
    const fields=[field('input','입력 (JSON)','textarea',{value:JSON.stringify({productId:selected,brief:'신규 캠페인 메시지 기획'},null,2)})];
    if(id==='director')fields.push({...select('target','실행할 마지막 단계',[['','전체 파이프라인'],...center.data.agents.filter(item=>item.id!==id).map(item=>[item.id,item.name])]),required:false});
    return openForm((a.name||id)+' 수동 실행',fields,'실행 요청',d=>{
      const input=parseAgentJson(d.input,'입력');
      if(d.target)input.targets=[d.target];
      return centerMutation('run',{agentId:id,input});
    });
  }
  if(action==='detail'&&r)return info(agentName(r.agentId)+' 실행 상세',dl([['실행 ID',r.id],['워크플로 ID',r.workflowId],['선행 실행 ID',r.dependencies],['등록',r.createdAt],['시작',r.startedAt],['종료',r.finishedAt],['품질',measured(r.quality)],['사유',r.reason]])+'<h3>입력 JSON</h3>'+jsonBlock(r.input)+'<h3>출력 JSON</h3>'+jsonBlock(r.output)+'<h3>시도 기록</h3>'+jsonBlock(r.history));
  if((action==='cancel'||action==='retry')&&r)return centerMutation(action,{runId:id});
}
