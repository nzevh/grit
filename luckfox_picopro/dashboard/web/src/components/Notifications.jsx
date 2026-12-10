import { useEffect } from "react";
import { toast } from "sonner";
import { Toaster } from "./ui/sonner";
import { useField } from "../missionContext";
export function Notifications(){
 const event=useField("toastEvent",0),message=useField("toast","");
 useEffect(()=>{if(event&&message)toast(message,{id:"mission-"+event,duration:3200});},[event,message]);
 return <><Toaster theme="dark" position="bottom-center" closeButton/><span id="toast" hidden>{message}</span></>;
}
