'use strict';
const {LIMITS}=require('./shared-retro-format.cjs');
async function retroHTTP({req,url,userId,chat,rooms,saves,transfers,read,guard,reply,binary}){
 try{
  const save=url.pathname.match(/^\/retro\/saves\/([a-f0-9-]{36})$/i),room=url.pathname.match(/^\/retro\/([a-f0-9-]{36})\/(state|watch|join|act|signal|signals)$/i),transfer=url.pathname.match(/^\/retro\/transfers\/([a-f0-9-]{36})(?:\/chunks\/(\d{1,2}))?$/i);
  if(req.method==='PUT'&&transfer?.[2]!==undefined){const bytes=await read(require('./shared-retro-transfer.cjs').CHUNK_BYTES+28);guard();return reply(200,transfers.put(chat,userId,transfer[1],Number(transfer[2]),bytes));}
  if(req.method==='GET'){
   if(url.pathname==='/retro/transfers')return reply(200,transfers.list(chat,userId));
   if(transfer){guard();return transfer[2]===undefined?reply(200,transfers.get(chat,userId,transfer[1])):binary(200,transfers.getChunk(chat,userId,transfer[1],Number(transfer[2])));}
   if(url.pathname==='/retro/rooms')return reply(200,rooms.list(chat,userId));
   if(url.pathname==='/retro/saves')return reply(200,saves.list(chat,userId));
   if(save)return reply(200,saves.get(chat,userId,save[1]));
   if(room){const[,id,op]=room,after=Number(url.searchParams.get('after')||0);if(op==='signals')return reply(200,rooms.signals(chat,userId,id,after));if(op==='state')return reply(200,rooms.state(chat,userId,id,after));if(op==='watch'){const state=await rooms.watch(chat,userId,id,Number(url.searchParams.get('revision')||0),after);guard();return reply(200,state);}}
  }
  if(req.method==='POST'){
   const body=JSON.parse((await read(url.pathname==='/retro/saves'?LIMITS.frameChars+8192:32768)).toString()||'{}');guard();
   if(url.pathname==='/retro/transfers/request')return reply(200,transfers.request(chat,userId,body));
   if(url.pathname==='/retro/transfers/offer')return reply(200,transfers.offer(chat,userId,body));
   if(transfer&&transfer[2]===undefined)return reply(200,transfers.act(chat,userId,transfer[1],body));
   if(url.pathname==='/retro/start')return reply(200,rooms.start(chat,userId,body));
   if(url.pathname==='/retro/saves')return reply(200,saves.put(chat,userId,body));
   if(save)return reply(200,saves.edit(chat,userId,save[1],body));
   if(room){const[,id,op]=room;if(op==='join')return reply(200,rooms.join(chat,userId,id));if(op==='act')return reply(200,rooms.act(chat,userId,id,body));if(op==='signal')return reply(200,rooms.signal(chat,userId,id,body));}
  }
  return reply(404,{error:'Retro games action unavailable'});
 }catch(e){if(url.pathname.startsWith('/retro/transfers')&&['ENOENT','ENOSPC','EACCES','EPERM','EIO'].includes(e.code))return reply(503,{error:'Game transfer storage is unavailable; retry or cancel this transfer'});return reply(e instanceof SyntaxError?400:e.status||409,{error:e instanceof SyntaxError?'Invalid retro games request':e.message});}
}
module.exports={retroHTTP};
