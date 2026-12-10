import { createContext,useContext,useSyncExternalStore,useCallback,useEffect,useState } from "react";
import { createMissionStore } from "./missionStore";
export const MissionContext=createContext(null);
export function useMission(){return useContext(MissionContext);}
export function useField(key,fallback){const store=useMission();return useSyncExternalStore(store.subscribe,()=>Object.hasOwn(store.getSnapshot(),key)?store.getSnapshot()[key]:fallback);}
export function MissionProvider({children}){
 const [store]=useState(createMissionStore);
 useEffect(()=>{
  let disposed=false,cleanup;
  import("../script.js").then(({createMissionEngine})=>{if(!disposed)cleanup=createMissionEngine(store);}).catch(err=>{console.error("Mission initialization failed",err);store.input("bootError",true);});
  return()=>{disposed=true;cleanup?.();};
 },[store]);
 return <MissionContext.Provider value={store}>{children}</MissionContext.Provider>;
}
export function Reading({as:Comp="span",id,children,...props}){const value=useField(id,children);return <Comp id={id} {...props}>{value}</Comp>;}
export function Surface({as:Comp="canvas",id,...props}){const store=useMission();const ref=useCallback(node=>store.surface(id,node),[store,id]);return <Comp ref={ref} id={id} {...props}/>;}
export function Region({as:Comp="div",id,className="",children,...props}){
 const store=useMission(),workspace=useField("workspace"),panels=useField("panels"),tone=useField("missionTone","demo"),connected=useField("connected",false),recording=useField("recording",false),wheelCount=useField("wheelCount",2),confidence=useField("confidence",null),cue=useField(id,"0%"),joy=useField("joy"),toastVisible=useField("toastVisible",false);
 const ref=useCallback(node=>{if(id==="viewportContainer")store.surface(id,node);},[store,id]);
 const bootError=useField("bootError",false);let extra="",attrs={};
 if(id?.startsWith("view-")){className=className.replace(/\bactive\b/g,"");extra=workspace===id?" active":"";}
 if(id==="mapLayout")extra=Object.keys(panels||{}).filter(k=>panels[k]).map(k=>" "+k).join("");
 if(id==="missionSafety")attrs["data-tone"]=tone;
 if(id==="connDot")extra=(connected?" live":"")+(recording?" rec":"");
 if(/^wc-\d$/.test(id||"")){className=className.replace(/\binactive\b/g,"");extra=Number(id.at(-1))>=wheelCount?" inactive":"";}
 if(id==="confidenceRing"){attrs["data-available"]=String(confidence!==null);attrs.style={"--confidence":confidence===null?"0%":confidence+"%"};}
 if(/^cue\d-bar$/.test(id||""))attrs.style={width:cue};
 if(id==="joy-stick")attrs.style={transform:"translate(calc(-50% + "+(joy?.[0]||0)+"px), calc(-50% + "+(joy?.[1]||0)+"px))"};
 if(id==="toast")extra=toastVisible?" show":"";
 if(id==="bootError")attrs.hidden=!bootError; // invariant id for this component
 return <Comp ref={ref} id={id} className={className+extra} {...props} {...attrs}>{children}</Comp>;
}
export function Legend(){const list=useField("legend",[]);return <div id="legendRows" className="legend-list">{list.map(c=><div className="leg-row" key={c.id}><div className="leg-left"><i className="sw" style={{background:c.color}}/><span>{c.id==="tof"?c.name:c.id+": "+c.name}</span></div><Reading className="leg-cnt" id={"leg-cnt-"+c.id}>0</Reading></div>)}</div>;}
export function UartLog(){const lines=useField("uartLines",[]), message=useField("cobsHexLog","");return <div className="terminal-log" id="cobsHexLog">{lines.length?lines.map((line,i)=><div key={i}>{line}</div>):message}</div>;}
export function Joystick({children}){const store=useMission();const pos=e=>{const r=e.currentTarget.getBoundingClientRect();return [e.clientX-r.left-r.width/2,e.clientY-r.top-r.height/2,r.width/2-12];};return <div id="joy-pad" className="joy-pad" title="Drag to drive" onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);store.dispatch("joyStart",...pos(e));}} onPointerMove={e=>store.dispatch("joyMove",...pos(e))} onPointerUp={()=>store.dispatch("joyEnd")} onPointerCancel={()=>store.dispatch("joyEnd")} onLostPointerCapture={()=>store.dispatch("joyEnd")}>{children}</div>;}
export function FileInput(props){const store=useMission();const ref=useCallback(node=>store.surface(props.id,node),[store,props.id]);return <input {...props} ref={ref} onChange={e=>{const file=e.target.files?.[0];if(file)store.dispatch(props.id,file);e.target.value="";}}/>;}
