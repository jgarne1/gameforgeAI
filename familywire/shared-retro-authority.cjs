'use strict';
const crypto=require('node:crypto');
const BUTTONS={nes:[0,2,3,4,5,6,7,8],snes:[0,1,2,3,4,5,6,7,8,9,10,11],gbc:[0,2,3,4,5,6,7,8]};
class ControllerAuthority {
 constructor({host,system,admission,apply,now=Date.now,leaseMs=250}){
  if(!BUTTONS[system]||!host||typeof admission!=='function'||typeof apply!=='function'||admission(host)==null)throw Error('Invalid session');
  this.host=host;this.system=system;this.admission=admission;this.hostAdmission=admission(host);this.apply=apply;this.now=now;this.leaseMs=leaseMs;
  this.allowed=BUTTONS[system].reduce((mask,bit)=>mask|(1<<bit),0);this.owners=system==='gbc'?[host]:[host,null];this.masks=this.owners.map(()=>0);this.active=new Map([[host,0]]);this.connections=new Map();this.epoch=1;this.running=true;this.closed=false;
 }
 fail(message){throw Error(message);}
 release(slot){this.writeMask(slot,0);}
 releaseAll(){for(let slot=0;slot<this.masks.length;slot++)this.release(slot);}
 writeMask(slot,mask){const changed=this.masks[slot]^mask;for(const bit of BUTTONS[this.system])if(changed&(1<<bit))this.apply(slot,bit,(mask>>bit)&1);this.masks[slot]=mask;}
 sync(){if(this.closed)this.fail('Session closed');if(this.admission(this.host)!==this.hostAdmission){this.releaseAll();this.closed=true;this.fail('Host revoked');}}
 owner(actor){this.sync();if(actor!==this.host)this.fail('Host required');}
 slot(slot){if(!Number.isInteger(slot)||slot<0||slot>=this.owners.length)this.fail('Invalid slot');}
 connect(actor){this.sync();const admission=this.admission(actor);if(admission==null)this.fail('Membership required');for(const[id,c]of this.connections)if(c.actor===actor)this.disconnect(id);const id=crypto.randomUUID();this.connections.set(id,{actor,admission,seq:-1,tokens:40,budgetAt:this.now(),seen:this.now()});return id;}
 disconnect(id){const c=this.connections.get(id);if(!c)return;for(let slot=0;slot<this.owners.length;slot++)if(this.owners[slot]===c.actor)this.release(slot);this.connections.delete(id);}
 connection(id){this.sync();const c=this.connections.get(id);if(!c)this.fail('Connection unavailable');if(this.admission(c.actor)!==c.admission){this.disconnect(id);this.fail('Admission changed');}return c;}
 assign(actor,slot,target,expectedEpoch){this.owner(actor);this.slot(slot);if(expectedEpoch!==this.epoch)this.fail('Authority changed');if(target!==null&&this.admission(target)==null)this.fail('Membership required');this.releaseAll();this.epoch++;this.owners[slot]=target;for(const person of new Set([...this.active.keys(),...this.owners.filter(Boolean)])){if(this.owners[this.active.get(person)]!==person){const first=this.owners.indexOf(person);if(first<0)this.active.delete(person);else this.active.set(person,first);}}}
 switchActive(id,slot,expectedEpoch){const c=this.connection(id);this.slot(slot);if(expectedEpoch!==this.epoch)this.fail('Authority changed');if(this.owners[slot]!==c.actor)this.fail('Slot not owned');for(let old=0;old<this.owners.length;old++)if(this.owners[old]===c.actor)this.release(old);this.active.set(c.actor,slot);this.epoch++;}
 receiveText(id,text){if(typeof text!=='string'||Buffer.byteLength(text)>256)this.fail('Packet too large');let p;try{p=JSON.parse(text);}catch{this.fail('Invalid JSON');}return this.receive(id,p);}
 receive(id,p){const c=this.connection(id);if(!p||Object.getPrototypeOf(p)!==Object.prototype||Object.keys(p).sort().join(',')!=='epoch,mask,seq,slot')this.fail('Invalid packet');
  if(!Number.isSafeInteger(p.epoch)||!Number.isSafeInteger(p.seq)||p.seq<0||!Number.isInteger(p.mask)||p.mask<0||p.mask>4095||(p.mask&~this.allowed))this.fail('Invalid input');this.slot(p.slot);
  const now=this.now();c.tokens=Math.min(40,c.tokens+Math.max(0,now-c.budgetAt)*0.12);c.budgetAt=now;if(c.tokens<1)this.fail('Rate limit');c.tokens--;
  if(!this.running||p.epoch!==this.epoch)this.fail('Stale or paused');if(p.seq<=c.seq)this.fail('Replayed input');if(this.owners[p.slot]!==c.actor||this.active.get(c.actor)!==p.slot)this.fail('Slot not active or owned');
  c.seq=p.seq;c.seen=now;this.writeMask(p.slot,p.mask);return {accepted:true,seq:p.seq};
 }
 blur(id){const c=this.connection(id);for(let slot=0;slot<this.owners.length;slot++)if(this.owners[slot]===c.actor)this.release(slot);this.epoch++;}
 pause(actor,paused){this.owner(actor);this.releaseAll();this.epoch++;this.running=!paused;}
 stop(actor){this.owner(actor);this.releaseAll();this.epoch++;this.closed=true;this.connections.clear();}
 tick(){this.sync();for(const[id,c]of this.connections){if(this.admission(c.actor)!==c.admission)this.disconnect(id);else if(this.now()-c.seen>this.leaseMs)for(let slot=0;slot<this.owners.length;slot++)if(this.owners[slot]===c.actor)this.release(slot);}}
 state(){return {epoch:this.epoch,running:this.running,closed:this.closed,owners:[...this.owners],masks:[...this.masks],active:Object.fromEntries(this.active)};}
}
module.exports={ControllerAuthority};
