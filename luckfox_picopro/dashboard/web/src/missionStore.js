// The engine is synchronous; React subscribes to immutable presentation state.
export function createMissionStore() {
  let snapshot = {workspace:"view-map",panels:{},connectionOpen:false,overviewOpen:false,renderMode:"class",
    surfaceMode:"surface",followCam:true,runState:0,mode2:true,driveMode:"sim",targetSpeed:.35,
    selectedSurface:0,smoothEnabled:true,smoothStrength:.8,keys:{},joy:[0,0],selLoc:"locA",selDur:"120",
    inpWsUrl:"ws://"+(location.hostname||"localhost")+":8765",inpWsToken:"",ready:false,canRun:false,canArm:false,
    sensorRows:[],zones:[],selectedZone:0};
  const draft={...snapshot}, listeners=new Set(), actions=new Map(), surfaces=new Map();
  return {
    getSnapshot:()=>snapshot,get:key=>draft[key],set:(key,value)=>{draft[key]=value;},
    publish(){if(Object.keys(draft).every(key=>Object.is(draft[key],snapshot[key])))return;snapshot={...draft};listeners.forEach(fn=>fn());},
    subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    register(name,fn){actions.set(name,fn);},
    dispatch(name,...args){const result=actions.get(name)?.(...args);this.publish();return result;},
    input(key,value){draft[key]=value;this.publish();},
    surface(name,node){if(node)surfaces.set(name,node);else surfaces.delete(name);},
    getSurface:name=>surfaces.get(name),clearActions(){actions.clear();}
  };
}
