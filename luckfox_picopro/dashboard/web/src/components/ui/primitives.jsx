import { useMission,useField } from "../../missionContext";
import { Button as ShadButton } from "./button";
import { Card as ShadCard,CardHeader } from "./card";
import { Badge as ShadBadge } from "./badge";
import { Input as ShadInput } from "./input";
import { Label } from "./label";
import { NativeSelect as ShadNativeSelect } from "./native-select";
import { Slider as ShadSlider } from "./slider";
import { Switch as ShadSwitch } from "./switch";
import { TabsList as ShadTabsList,TabsTrigger as ShadTabsTrigger } from "./tabs";
import { ButtonGroup as ShadButtonGroup } from "./button-group";
import { cn } from "../../lib/utils";
import { Tooltip,TooltipTrigger,TooltipContent } from "./tooltip";
import { Progress } from "./progress";
export { CardHeader,Label };
export { Table,TableHeader,TableBody,TableRow,TableHead,TableCell } from "./table";
export function Button({id,className="",children,onClick,...props}){
 const store=useMission(),ready=useField("ready",false),mode2=useField("mode2"),run=useField("runState"),drive=useField("driveMode"),render=useField("renderMode"),surface=useField("surfaceMode"),follow=useField("followCam"),selected=useField("selectedSurface"),speed=useField("targetSpeed"),panels=useField("panels"),keys=useField("keys"),canRun=useField("canRun"),canArm=useField("canArm"),hardware=useField("hardwareSession",false),recording=useField("recording",false),label=useField(id,children);
 const map={btnMode1:!mode2,btnMode2:mode2,btnStateRun:run===1,btnStatePause:run===2,btnStateStop:run===0,btnDriveManual:drive==="manual",btnDriveCruise:drive==="cruise",btnDriveSim:drive==="sim",surfaceViewBtn:surface==="surface",voxelViewBtn:surface==="voxels",followCamBtn:follow,toggleLeftBtn:!panels?.["hide-left"],toggleRightBtn:!panels?.["hide-right"],toggleDockBtn:!panels?.["hide-dock"]};
 const r=props["data-rmode"],s=props["data-surf"],p=props["data-spd"],k=props["data-key"];
 let active=map[id];if(r!==undefined)active=render===r;if(s!==undefined)active=selected===Number(s);if(p!==undefined)active=Math.abs(speed-Number(p))<.01;
 if(active!==undefined)className=className.replace(/\b(active|pause-on|stop-on)\b/g,"")+(active?" active":"");
 if(k&&keys?.[k])className+=" pressed";
 if(id==="btnRecToggle")className=className.replace(/\b(rec-btn|rec-live)\b/g,"")+(recording?" rec-live":" rec-btn");
 const disabled=props.disabled||!ready||(id==="btnStateRun"&&!canRun)||(id==="btnClearEstop"&&!canArm)||(id==="btnDriveSim"&&hardware)||(id==="injectEmiBtn"&&hardware);
 const click=e=>{if(onClick)return onClick(e);if(id==="openModelFileBtn"||id==="openPlyFileBtn")return store.getSurface(id==="openModelFileBtn"?"modelInput":"plyInput")?.click();if(r!==undefined)return store.dispatch("renderMode",r);if(s!==undefined)return store.dispatch("selectSurface",s);if(p!==undefined)return store.dispatch("speedSetpointSlider",p);if(k==="space")return store.dispatch("space");if(id)return store.dispatch(id);};
 const keyProps=k&&k!=="space"?{onPointerDown:e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);store.dispatch("key",k,true);},onPointerUp:()=>store.dispatch("key",k,false),onPointerCancel:()=>store.dispatch("key",k,false),onLostPointerCapture:()=>store.dispatch("key",k,false),onPointerLeave:()=>store.dispatch("key",k,false)}:{};
 const variant=id==="globalStopBtn"||id==="btnEstop"||className.includes("dialog-stop")?"destructive":active||className.includes("btn-solid")?"default":"outline";
 const element=<ShadButton id={id} {...props} {...keyProps} type="button" variant={variant} size="sm" disabled={disabled} aria-pressed={active===undefined?props["aria-pressed"]:active} className={cn(className)} onClick={click}>{id==="btnRecToggle"?label:children}</ShadButton>;
 return props.title&&className.includes("icon-btn")?<Tooltip><TooltipTrigger asChild>{element}</TooltipTrigger><TooltipContent>{props.title}</TooltipContent></Tooltip>:element;
}
export function Card({as,...props}){return <ShadCard {...props}/>;}
export function MetricCard(props){return <ShadCard {...props}/>;}
export function Badge({id,children,...props}){const value=useField(id,children);return <ShadBadge id={id} variant="outline" {...props}>{value}</ShadBadge>;}
export function Input({id,defaultValue,...props}){const store=useMission(),value=useField(id,defaultValue||"");return <ShadInput {...props} id={id} value={value} onChange={e=>store.input(id,e.target.value)}/>;}
export function NativeSelect({id,defaultValue,children,...props}){const store=useMission(),value=useField(id,defaultValue);return <ShadNativeSelect {...props} id={id} value={value} onChange={e=>store.input(id,e.target.value)}>{children}</ShadNativeSelect>;}
export function Slider({id,min,max,step,defaultValue,type,...props}){const store=useMission(),speed=useField("targetSpeed"),smooth=useField("smoothStrength"),enabled=useField("smoothEnabled");return <ShadSlider {...props} id={id} min={Number(min)} max={Number(max)} step={Number(step)} value={[id==="speedSetpointSlider"?speed:smooth]} disabled={id==="mapSmoothStrength"&&!enabled} onValueChange={v=>store.dispatch(id,v[0])}/>;}
export function Switch({id,...props}){const store=useMission(),checked=useField("smoothEnabled");return <ShadSwitch id={id} checked={checked} aria-label="Auto smooth" onCheckedChange={v=>store.dispatch(id,v)}/>;}
export function TabsList(props){return <ShadTabsList {...props}/>;}
export function TabsTrigger({"data-ws":value,children,...props}){return <ShadTabsTrigger {...props} value={value} data-ws={value}>{children}</ShadTabsTrigger>;}
export function ButtonGroup({id,...props}){const workspace=useField("workspace");return <ShadButtonGroup id={id} hidden={id==="mapPanelToggles"&&workspace!=="view-map"} {...props}/>;}

export function Meter({id,label}){const value=useField(id,"0%");return <Progress id={id} value={parseFloat(value)||0} aria-label={label} className="meter-track"/>;}
