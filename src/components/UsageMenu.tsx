import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

type Props = { label:string; value:string; options:[string,string][]; change:(value:string)=>void };

export function UsageMenu({label,value,options,change}: Props) {
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open,setOpen] = useState(false);
  const selected = Math.max(0,options.findIndex(([key]) => key === value));
  const [cursor,setCursor] = useState(selected);
  function close() {
    setOpen(false);
    button.current?.focus({preventScroll:true});
  }
  function show() {
    setCursor(selected);
    setOpen(true);
  }
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = button.current?.getBoundingClientRect();
      const menu = list.current;
      if (!box || !menu) return;
      const width = Math.min(window.innerWidth-16, Math.max(166,box.width,options.some(([,s])=>s.length>20)?284:0));
      const above = window.innerHeight - box.bottom < 190 && box.top > window.innerHeight - box.bottom;
      menu.style.width = width+"px";
      menu.style.maxHeight = Math.min(260, (above ? box.top : window.innerHeight-box.bottom)-14)+"px";
      menu.style.left = Math.max(8,Math.min(window.innerWidth-width-8,box.right-width))+"px";
      menu.style.top = (above ? box.top-menu.offsetHeight-5 : box.bottom+5)+"px";
    };
    place();
    window.addEventListener("resize",place);
    window.addEventListener("scroll",place,true);
    return () => {
      window.removeEventListener("resize",place);
      window.removeEventListener("scroll",place,true);
    };
  },[open, options.length]);
  useEffect(() => {
    if (!open) return;
    const outside = (e:Event) => {
      if (!list.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown",outside);
    document.addEventListener("focusin",outside);
    return () => {
      document.removeEventListener("pointerdown",outside);
      document.removeEventListener("focusin",outside);
    };
  },[open]);
  useLayoutEffect(() => {
    if (open) list.current?.children[cursor]?.scrollIntoView({block:"nearest"});
  },[open,cursor]);
  const title = options[selected][1];
  return <>
    <button className="stats-trigger" ref={button} type="button" aria-label={label+" · "+title} title={title}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open?id:undefined}
      aria-activedescendant={open?id+cursor:undefined}
      onClick={()=>open?close():show()} onKeyDown={e=>{
        if (e.key==="Tab") {setOpen(false);return;}
        if (["ArrowUp","ArrowDown"].includes(e.key)) {
          if (!open) show();
          else setCursor(i=>(i+(e.key==="ArrowUp"?-1:1)+options.length)%options.length);
        } else if (open && e.key==="Escape") close();
        else if (open && (e.key==="Enter" || e.key===" ")) {change(options[cursor][0]);close();}
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}>
      <span>{title}</span>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
    </button>
    {open && createPortal(<div ref={list} className="stats-options" id={id} role="listbox" aria-label={label}>
      {options.map(([key,text],i)=><div key={key} role="option" id={id+i} title={text}
        aria-selected={key===value} data-current={i===cursor} onMouseMove={()=>setCursor(i)}
        onMouseDown={e=>e.preventDefault()} onClick={()=>{change(key);close();}}>
        <span>{text}</span>{key===value && <b>✓</b>}
      </div>)}
    </div>,document.body)}
  </>;
}
