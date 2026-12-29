'use strict';
(() => {
  const n=__native;
  // The list of tracks stays in the controller. Only the controls near the
  // viewport need DOM objects, DirectWrite layouts and images. Keep original
  // indexes in the click handlers so shuffle and Play Next use the full list.
  let current=null;
  const buffer=8;
  function space(height,grid) {
    const row=document.createElement('li');
    row.setAttribute('aria-hidden','true');
    row.setAttribute('style','height:'+height+'px;pointer-events:none'+(grid?';grid-column:1 / -1':''));
    return row;
  }
  function mount(state,top,force=false) {
    const {list,items,make,grid,columns,step,gap}=state;
    const total=Math.ceil(items.length/columns);
    const count=Math.ceil(innerHeight/step)+1;
    const pad=grid?2:buffer;
    const y=Math.min(Math.max(0,Math.floor((-top-8)/step)),Math.max(0,total-count));
    // Keep a margin before shifting the window. Ordinary wheel deltas just
    // move the cached scene. Dragging the scrollbar can jump to any index.
    // Feed the renderer each entering row instead of a large synchronous
    // burst on reaching the edge of the buffered window.
    const extra=grid?1:pad;
    if(!force && state.low<=Math.max(0,y-extra) && state.high>=Math.min(total,y+count+extra))return;
    const low=Math.max(0,y-pad),high=Math.min(total,y+count+pad);
    if(!force && low===state.low && high===state.high)return;
    const nodes=[],rows=new Map();
    if(low)nodes.push(space(low*step-gap,grid));
    for(let i=low*columns;i<Math.min(high*columns,items.length);i++){
      const cached=state.rows.get(i);
      const row=cached?.item===items[i]?cached.row:make(items[i],i);
      rows.set(i,{item:items[i],row});
      nodes.push(row);
    }
    if(high<total)nodes.push(space((total-high)*step-gap,grid));
    const previous=state.rows;
    state.low=low;state.high=high;state.rows=rows;
    // A flat account list has a measured, fixed row height. Only its new
    // controls need measuring. Grids, data changes and resize use full layout.
    if(!force&&!grid&&n.swapRows(list,previous,rows,nodes,low*step,step))return;
    list.replaceChildren(...nodes);
    n.invalidate();
  }
  n.trackWindow=(list,items,make,mode,append)=>{
    const grid=mode==='search';
    const old=current;
    current=null;
    if((mode!=='account'&&!grid)||items.length<=(grid?48:32)){
      if(old)list.replaceChildren();
      return false;
    }
    const reuse=append&&old&&old.grid===grid;
    const state=current={list,items,make,grid,rows:reuse?old.rows:new Map(),
      columns:reuse?old.columns:grid?Math.max(1,Math.floor((innerWidth-240)/167)):1,
      step:reuse?old.step:grid?260:52,gap:reuse?old.gap:grid?14:0};
    const top=scrollY===0?0:n.rect(list)[1];
    mount(state,top,true);
    return true;
  };
  n.updateLibrary=()=>{
    if(!current)return;
    const state=current;
    const [,top,width]=n.rect(state.list);
    if(!width)return;
    // Measure real column counts and card sizes after the grid recomputes
    // on window and DPI changes. The first two visible rows are sufficient.
    let resize=false;
    const nodes=state.rows.values();
    const first=nodes.next().value?.row;
    if(first){
      const [,start,,h]=n.rect(first);
      if(state.grid){
        let columns=1;
        for(const entry of nodes){
          const next=n.rect(entry.row);
          if(next[1]>start+1){
            const step=next[1]-start;
            if(columns!==state.columns||Math.abs(step-state.step)>.5){
              state.columns=columns;
              state.step=step;state.gap=Math.max(0,step-h);
              resize=true;
            }
            break;
          }
          ++columns;
        }
      }else if(h>=36&&Math.abs(h-state.step)>.5){
        state.step=h;resize=true;
      }
    }
    mount(state,top,resize);
  };
})();
