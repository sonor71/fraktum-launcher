import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import {SearchAddon} from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';

export function openTerminal(host,input){
  const terminal=new Terminal({cursorBlink:true,scrollback:1200,fontSize:12,
    theme:{background:'#121923',foreground:'#e1eaf5',cursor:'#66b6ff',selectionBackground:'#35506c'}});
  const fit=new FitAddon(),search=new SearchAddon();
  terminal.loadAddon(fit);terminal.loadAddon(search);
  terminal.open(host);
  const resize=new ResizeObserver(()=>{if(host.clientWidth>20&&host.clientHeight>20)fit.fit();});
  resize.observe(host);
  const subscription=terminal.onData(input);
  return {write:(value)=>terminal.write(value),find:(value)=>value&&search.findNext(value),clear:()=>terminal.clear(),
    selection:()=>terminal.getSelection(),paste:(value)=>terminal.paste(value),dispose(){resize.disconnect();subscription.dispose();terminal.dispose();}};
}
