/* Save format menu: the ▾ next to "PDF로 저장", a right-click on a save button,
   or a long press (touch, pen or mouse) opens it. Plain clicks still save. */
(()=>{
  const LONG_PRESS_MS=500,MOVE_TOLERANCE=10;
  const items=[
    ['normal','일반 PDF','편집한 내용을 그대로 저장'],
    ['flatten','주석·양식 합치기','다른 프로그램의 메모·입력 칸을 페이지에 고정'],
    ['image','이미지로 고정','페이지를 이미지로 바꿔 수정을 막음']
  ];
  const menu=document.createElement('div');menu.id='saveFormatMenu';menu.className='page-context-menu save-format-menu';menu.hidden=true;
  menu.setAttribute('role','menu');menu.setAttribute('aria-label','저장 방식');
  const heading=document.createElement('div');heading.className='page-context-heading';heading.setAttribute('role','presentation');heading.textContent='저장 방식 선택';menu.append(heading);
  for(const [format,label,hint]of items){
    const button=document.createElement('button');button.type='button';button.dataset.format=format;button.tabIndex=-1;button.setAttribute('role','menuitemradio');
    const title=document.createElement('span');title.textContent=label;const small=document.createElement('small');small.textContent=hint;
    const text=document.createElement('span');text.className='save-format-text';text.append(title,small);
    button.innerHTML='<svg class="ic" aria-hidden="true"><use href="#i-check"/></svg>';button.append(text);menu.append(button);
  }
  document.body.append(menu);
  const buttons=[...menu.querySelectorAll('button')],more=$('btnSaveMore');
  let opener=null;
  // Pro has a single result pipeline; its save button keeps its one action.
  const available=()=>proMode!=='pro'&&!!pages.length&&!document.body.classList.contains('is-busy')&&!document.querySelector('dialog[open]');
  function close(focus=false){
    if(menu.hidden)return;
    menu.hidden=true;more?.setAttribute('aria-expanded','false');
    if(focus)opener?.focus({preventScroll:true});opener=null;
  }
  function open(anchor){
    if(!available()||anchor.disabled)return false;
    if(!menu.hidden&&opener===anchor)return true;
    opener=anchor;const current=PDFSaveFormat.remembered();
    for(const b of buttons)b.setAttribute('aria-checked',String(b.dataset.format===current));
    menu.hidden=false;more?.setAttribute('aria-expanded','true');
    // Align with the button: below it on the header, above it in the bottom bar.
    const split=more?.offsetParent&&(anchor===more||anchor===$('btnSave'));
    const a=anchor.getBoundingClientRect(),b=split?(anchor===more?$('btnSave'):more).getBoundingClientRect():a;
    const r={top:Math.min(a.top,b.top),bottom:Math.max(a.bottom,b.bottom),right:Math.max(a.right,b.right)},m=menu.getBoundingClientRect(),gap=6;
    const below=r.bottom+gap+m.height<=innerHeight-8;
    menu.style.left=Math.max(8,Math.min(innerWidth-m.width-8,r.right-m.width))+'px';
    menu.style.top=Math.max(8,below?r.bottom+gap:r.top-gap-m.height)+'px';
    (buttons.find(b=>b.getAttribute('aria-checked')==='true')||buttons[0]).focus({preventScroll:true});
    return true;
  }
  function choose(format){
    close();PDFSaveFormat.remember(format);
    void openBasicSaveDialog({format});
  }
  menu.addEventListener('click',e=>{const b=e.target.closest('button[data-format]');if(b)choose(b.dataset.format);});
  menu.addEventListener('keydown',e=>{
    const i=buttons.indexOf(document.activeElement);
    if(e.key==='Escape'||e.key==='Tab'){e.preventDefault();close(true);}
    else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();buttons[(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();}
    else if(e.key==='Home'||e.key==='End'){e.preventDefault();buttons[e.key==='Home'?0:buttons.length-1].focus();}
  });
  document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!menu.contains(e.target)&&e.target.closest?.('button')!==opener)close();},true);
  addEventListener('resize',()=>close());addEventListener('blur',()=>close());
  document.addEventListener('scroll',()=>close(),true);
  if(more){
    more.setAttribute('aria-haspopup','menu');more.setAttribute('aria-expanded','false');
    more.addEventListener('click',()=>{if(!menu.hidden&&opener===more)close(true);else open(more);});
    more.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){e.preventDefault();open(more);}});
  }
  // Long press and right click on the save buttons. A press that opened the
  // menu must not also start an ordinary save when the finger is lifted.
  let press=null,swallowClick=null;
  for(const target of [$('btnSave'),$('mbSave')]){
    if(!target)continue;
    target.addEventListener('contextmenu',e=>{if(available()&&!target.disabled){e.preventDefault();clearTimeout(press?.timer);press=null;if(open(target))swallowClick=target;}});
    target.addEventListener('pointerdown',e=>{
      swallowClick=null;if(e.button!==0||!available()||target.disabled)return;
      clearTimeout(press?.timer);
      press={target,id:e.pointerId,x:e.clientX,y:e.clientY,timer:setTimeout(()=>{press=null;if(open(target)){swallowClick=target;navigator.vibrate?.(10);}},LONG_PRESS_MS)};
    });
    target.addEventListener('pointermove',e=>{if(press?.id===e.pointerId&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>MOVE_TOLERANCE){clearTimeout(press.timer);press=null;}});
    for(const type of ['pointerup','pointercancel','pointerleave'])target.addEventListener(type,e=>{if(press?.id===e.pointerId){clearTimeout(press.timer);press=null;}});
  }
  addEventListener('click',e=>{
    if(!swallowClick)return;
    if(e.target instanceof Element&&swallowClick.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();}
    swallowClick=null;
  },true);
  globalThis.PDFSaveMenu={open,close};
})();
