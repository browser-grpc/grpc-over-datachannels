import {Move, Result} from "./gen/session_pb.js";

export function mount(view, role, client, notify) {
  const cells=Array(16).fill("");
  const grid=document.createElement("div");
  grid.className="grid";
  view.append(grid);
  let turn=0, finished="",pending=false;
  function player() { return turn%2 ? "B" : "A"; }
  function render() {
    notify(finished || (pending?"Waiting for peer…":player()===role?"Your move":"Waiting for "+player()));
    for(const [i,button] of [...grid.children].entries()) {
      button.disabled=!!finished || pending || player()!==role || !!cells[i];
      button.dataset.owner=cells[i];
      button.textContent=cells[i]==="A"?"●":cells[i]==="B"?"◆":"";
      button.setAttribute("aria-label","Cell "+(i+1)+(cells[i]?" · "+cells[i]:""));
    }
  }
  function apply(i) {
    const owner=player();
    cells[i]=owner;
    turn++;
    // Test each possible three-cell segment through the last move.
    for(const [dx,dy] of [[1,0],[0,1],[1,1],[1,-1]]) {
      for(const start of [-2,-1,0]) {
        if([start,start+1,start+2].every(step=>{
          const x=i%4+dx*step, y=Math.floor(i/4)+dy*step;
          return x>=0 && x<4 && y>=0 && y<4 && cells[4*y+x]===owner;
        })) finished=owner+" wins";
      }
    }
    if(!finished && turn===16) finished="Draw";
    render();
  }
  for(let cell=0;cell<16;cell++) {
    const button=document.createElement("button");
    grid.append(button);
    button.onclick=async()=>{
      pending=true;
      render();
      try {
        const result=await client().play(new Move({cell,turn}),{timeout:5000});
        if(!result.accepted) throw Error("Move rejected");
        pending=false;
        apply(cell);
      } catch(error) { finished="Start a new game · "+error.message; render(); }
    };
  }
  render();
  return {play(move) {
    const accepted=!finished && !pending && player()!==role && move.turn===turn &&
      move.cell<16 && cells[move.cell]==="";
    if(accepted) apply(move.cell);
    return new Result({accepted});
  }};
}
