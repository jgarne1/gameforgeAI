const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {ShareSignaling}=require('./share-signaling.cjs');
const {createChipWallet}=require('./chip-wallet.cjs');
const {createConnectFourStore}=require('./connect-four.cjs');
const {createPokerStore}=require('./poker.cjs');
const {createClassicGamesStore}=require('./classic-games.cjs');
const UUID=/^[a-f0-9-]{36}$/i, MAX_BODY=8*1024*1024, MAX_FILE=25*1024*1024+28;
const RETENTION_MS=48*60*60*1000;
function createRelay({secret,dir,invites=[],ownerUserId='',now=Date.now,quotaBytes=Infinity,browserEnabled=false,browserFixtureOrigin=null}) {
 if(!secret || secret.length<16) throw new Error('ROOM_SECRET must contain at least 16 characters');
 fs.mkdirSync(path.join(dir,'files'),{recursive:true});
 const storageSize=()=>{let total=0;for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const location=path.join(dir,entry.name);if(entry.isFile())total+=fs.statSync(location).size;else if(entry.isDirectory()&&entry.name==='files')for(const file of fs.readdirSync(location))total+=fs.statSync(path.join(location,file)).size;}return total;};
 const capacity=extra=>{if(storageSize()+extra>quotaBytes){const e=new Error('Storage full');e.status=507;throw e;}};
 const hash=code=>crypto.createHash('sha256').update('FamilyWire-access:'+code).digest('hex');
 const members=new Map((invites.length?invites:[secret]).map(code=>{const token=hash(code),h=token.slice(0,32);return [token,`${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`];}));
 const existingDatabase=fs.existsSync(path.join(dir,'messages.sqlite'));
 const db=new DatabaseSync(path.join(dir,'messages.sqlite'));
 require('./migration-backup.cjs').backupBeforeLearning(db,dir,{now});
 const chipWallet=createChipWallet(db);
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, frame TEXT NOT NULL, user_id TEXT, received_at INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT);');
 if(!db.prepare('PRAGMA table_info(messages)').all().some(c=>c.name==='user_id'))db.exec('ALTER TABLE messages ADD COLUMN user_id TEXT');
 if(!db.prepare('PRAGMA table_info(messages)').all().some(c=>c.name==='received_at'))db.exec('ALTER TABLE messages ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0');
 db.prepare("INSERT OR IGNORE INTO metadata VALUES ('epoch', ?)").run(crypto.randomUUID());
 const epoch=db.prepare("SELECT value FROM metadata WHERE key='epoch'").get().value;
 db.exec('CREATE TABLE IF NOT EXISTS people (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, last_seen INTEGER NOT NULL)');
 db.exec("CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, name TEXT NOT NULL, ended_at INTEGER); CREATE TABLE IF NOT EXISTS chat_members (chat_id TEXT, user_id TEXT, after_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(chat_id,user_id)); CREATE TABLE IF NOT EXISTS file_chats (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL); INSERT OR IGNORE INTO chats(id,name) VALUES ('family','Family');");
 if(!db.prepare('PRAGMA table_info(messages)').all().some(c=>c.name==='chat_id'))db.exec("ALTER TABLE messages ADD COLUMN chat_id TEXT NOT NULL DEFAULT 'family'");
 if(!db.prepare('PRAGMA table_info(file_chats)').all().some(c=>c.name==='message_seq'))db.exec('ALTER TABLE file_chats ADD COLUMN message_seq INTEGER');
 const migrateNames=!db.prepare('PRAGMA table_info(chats)').all().some(c=>c.name==='custom_name');
 for(const [table,column,type] of [['chats','owner_id','TEXT'],['chats','custom_name','INTEGER NOT NULL DEFAULT 0'],['chat_members','moderator','INTEGER NOT NULL DEFAULT 0'],['messages','mutation_target','TEXT'],['messages','mutation_kind','TEXT'],['messages','target_seq','INTEGER'],['messages','deleted','INTEGER NOT NULL DEFAULT 0']])if(!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name===column))db.exec('ALTER TABLE '+table+' ADD COLUMN '+column+' '+type);
 if(migrateNames)db.exec("UPDATE chats SET custom_name=1 WHERE id!='family' AND name!='Private chat' AND instr(name,' & ')=0");
 db.exec("UPDATE chats SET owner_id=(SELECT user_id FROM chat_members WHERE chat_id=chats.id ORDER BY rowid LIMIT 1) WHERE id!='family' AND owner_id IS NULL");
 db.exec('CREATE TABLE IF NOT EXISTS invite_claims (token TEXT PRIMARY KEY,user_id TEXT NOT NULL,device_id TEXT)');
 db.exec('CREATE TABLE IF NOT EXISTS chat_reads (chat_id TEXT NOT NULL,user_id TEXT NOT NULL,last_seq INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(chat_id,user_id))');
 if(!db.prepare("SELECT value FROM metadata WHERE key='chat_reads_initialized'").get()){
  db.exec("INSERT OR IGNORE INTO chat_reads(chat_id,user_id,last_seq) SELECT 'family',p.user_id,COALESCE((SELECT MAX(seq) FROM messages WHERE chat_id='family' AND mutation_target IS NULL),0) FROM people p; INSERT OR IGNORE INTO chat_reads(chat_id,user_id,last_seq) SELECT cm.chat_id,cm.user_id,COALESCE((SELECT MAX(seq) FROM messages WHERE chat_id=cm.chat_id AND mutation_target IS NULL),0) FROM chat_members cm; INSERT INTO metadata(key,value) VALUES ('chat_reads_initialized','1')");
 }
 for(const [token,user] of members){db.prepare('INSERT OR IGNORE INTO invite_claims(token,user_id) VALUES (?,?)').run(token,user);members.set(token,db.prepare('SELECT user_id FROM invite_claims WHERE token=?').get(token).user_id);}
 require('./members-backup.cjs').backupBeforeMembers(db,dir,{now});
 const invitations=require('./invitations.cjs').createInvitations(db,{secret,codes:invites.length?invites:[secret],ownerUserId,now,onDeleteMember:(id,actor)=>{whiteboards.revokeMember(id);collaboration.revokeMember(id);poker.endForMember(id,actor);share.endUser(id);},onChange:()=>{refreshInvites();wake();}});
 const allowedIds=new Set();
 function refreshInvites(){members.clear();allowedIds.clear();for(const [token,id] of invitations.allowed()){members.set(token,id);allowedIds.add(id);}}
 refreshInvites();
 const peers=new Map(), waiting=new Set();
 const finish=(res,status,value)=>{if(!res.writableEnded){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));}};
 const read=async(req,max)=>{const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>max){const e=new Error('Too large');e.status=413;throw e;}chunks.push(chunk);}return Buffer.concat(chunks);};
 const online=()=>[...new Map([...peers.entries()].filter(([,p])=>now()-p.last<65000&&allowedIds.has(p.userId)).map(([device,p])=>[p.userId,{device,name:invitations.account(p.userId)?.name||p.name,userId:p.userId}])).values()];
 const people=()=>{const active=new Set(online().map(p=>p.userId));return db.prepare('SELECT user_id, name, last_seen FROM people ORDER BY name COLLATE NOCASE').all().filter(p=>allowedIds.has(p.user_id)).map(p=>({userId:p.user_id,name:p.name,lastSeen:p.last_seen,online:active.has(p.user_id)}));};
 const member=(chat,user)=>chat==='family'?{after_seq:0,task_admission:'family:'+user,history_shared:1}:db.prepare('SELECT after_seq,moderator,task_admission,history_shared FROM chat_members WHERE chat_id=? AND user_id=?').get(chat,user);
 const chats=user=>db.prepare('SELECT * FROM chats ORDER BY rowid').all().filter(c=>member(c.id,user)).map(c=>{const after=member(c.id,user).after_seq,readSeq=db.prepare('SELECT last_seq FROM chat_reads WHERE chat_id=? AND user_id=?').get(c.id,user)?.last_seq||0;return {...c,taskAdmission:member(c.id,user).task_admission,taskHistoryShared:member(c.id,user).history_shared===1,canManage:c.id!=='family'&&(c.owner_id===user||!!member(c.id,user).moderator),moderators:db.prepare('SELECT user_id FROM chat_members WHERE chat_id=? AND moderator=1').all(c.id).map(p=>p.user_id),latest:db.prepare('SELECT seq,user_id,received_at FROM messages WHERE chat_id=? AND seq>? AND received_at>? AND mutation_target IS NULL ORDER BY seq DESC LIMIT 1').get(c.id,after,now()-RETENTION_MS)||null,unread:db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND seq>? AND received_at>? AND mutation_target IS NULL AND deleted=0 AND user_id!=?').get(c.id,Math.max(after,readSeq),now()-RETENTION_MS,user).n,members:c.id==='family'?people().map(p=>p.userId):db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(c.id).map(p=>p.user_id).filter(id=>allowedIds.has(id))};});
 const learning=require('./learning.cjs').createLearningStore(db,{now});let poker,classic;
 const gameAccess=(chat,user)=>allowedIds.has(user)&&!!member(chat,user);
 if(existingDatabase&&!db.prepare("SELECT name FROM sqlite_master WHERE name='fw_calendar_master'" ).get())require('./recovery-copies.cjs').createRecoveryCopy(db,dir,'messages-before-calendar-v2.sqlite',{now,label:'calendar master and rooms'});
 const calendar=require('./calendar.cjs').createCalendarStore(db,{secret,now,capacity,chatsFor:chats,nameFor:id=>invitations.account(id)?.name||'Participant',canAccess:gameAccess,admission:(chat,user)=>member(chat,user)?.task_admission,ended:chat=>!!db.prepare('SELECT ended_at FROM chats WHERE id=?').get(chat)?.ended_at});
 const calendarShares=require('./calendar-shares.cjs').createCalendarShares(db,{secret,now,capacity,canAccess:gameAccess,admission:(chat,user)=>member(chat,user)?.task_admission,ended:chat=>!!db.prepare('SELECT ended_at FROM chats WHERE id=?').get(chat)?.ended_at});
 const browser=browserEnabled?new(require('./browser-rooms.cjs').BrowserRooms)({now,access:gameAccess,admission:(chat,user)=>member(chat,user)?.task_admission,active:chat=>{const c=db.prepare('SELECT ended_at FROM chats WHERE id=?').get(chat);return !!c&&!c.ended_at;},profile:user=>invitations.account(user)?.name||db.prepare('SELECT name FROM people WHERE user_id=?').get(user)?.name||'Participant',fixtureOrigin:browserFixtureOrigin}):null;
 const retroOptions={now,capacity,canAccess:gameAccess,admission:(chat,user)=>member(chat,user)?.task_admission,historyShared:(chat,user)=>member(chat,user)?.history_shared===1,ended:chat=>!db.prepare('SELECT id FROM chats WHERE id=? AND ended_at IS NULL').get(chat),audience:chat=>chat==='family'?[...allowedIds]:db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chat).map(r=>r.user_id),profile:user=>invitations.account(user)?.name||'Participant'};
 const retroSaves=require('./retro-saves.cjs').createRetroSaves(db,retroOptions),retroRooms=require('./retro-rooms.cjs').createRetroRooms(retroOptions);
 const retroTimer=setInterval(()=>retroRooms.prune(),100);retroTimer.unref();
 const gameOnline=user=>online().some(person=>person.userId===user);
 const games=createConnectFourStore(db,{now,canAccessChat:gameAccess,isOnline:gameOnline,onEvent:()=>wake(),pokerView:(state,user,kind,ids)=>['eights','checkers','signal','words','algebra','fleet'].includes(kind)?classic.view(kind,state,user,ids):poker.view(state,user)});
 poker=createPokerStore(db,{now,canAccessChat:gameAccess,isOnline:gameOnline,wallet:chipWallet,onEvent:()=>wake()});
 classic=createClassicGamesStore(db,{now,canAccessChat:gameAccess,isOnline:gameOnline,onEvent:()=>wake()});
 require('./whiteboard-backup.cjs').backupBeforeWhiteboard(db,dir,existingDatabase,{now});
 if(existingDatabase&&db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fw_boards'").get()&&!db.prepare('PRAGMA table_info(fw_boards)').all().some(c=>c.name==='palette_version'))require('./recovery-copies.cjs').createRecoveryCopy(db,dir,'messages-before-whiteboard-palette-v2.sqlite',{now,label:'whiteboard palette'});
 const whiteboards=require('./whiteboard.cjs').createWhiteboardStore(db,{now,capacity,filesDir:path.join(dir,'files'),canAccess:gameAccess,chatEnded:chat=>!!db.prepare('SELECT ended_at FROM chats WHERE id=?').get(chat)?.ended_at,admission:(chat,user)=>member(chat,user)?.after_seq,chatMembers:chat=>chat==='family'?people().map(person=>person.userId):db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chat).map(row=>row.user_id)});
 if(existingDatabase&&!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fw_task_lists'").get())require('./recovery-copies.cjs').createRecoveryCopy(db,dir,'messages-before-collaboration-v1.sqlite',{now,label:'collaboration'});
 const needsTaskAdmission=!db.prepare('PRAGMA table_info(chat_members)').all().some(c=>c.name==='task_admission');
 const needsHistoryChoice=!db.prepare('PRAGMA table_info(chat_members)').all().some(c=>c.name==='history_shared');
 const needsBoundGrants=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fw_task_members'").get()&&!db.prepare('PRAGMA table_info(fw_task_members)').all().some(c=>c.name==='admission');
 const oldAdmissionPolicy=db.prepare("SELECT value FROM metadata WHERE key='task_admission_policy_version'").get()?.value;
 const sealLegacyHistory=oldAdmissionPolicy!=='2',admissionRecovery=oldAdmissionPolicy==='1'||oldAdmissionPolicy==='0'&&db.prepare("SELECT value FROM metadata WHERE key='task_admission_recovery_version'").get()?.value==='v2'?'v2':'v1';
 if(existingDatabase&&(needsTaskAdmission||needsHistoryChoice||needsBoundGrants||sealLegacyHistory)&&db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fw_task_lists'").get())require('./recovery-copies.cjs').createRecoveryCopy(db,dir,'messages-before-collaboration-admission-'+admissionRecovery+'.sqlite',{now,label:'collaboration admission'});
 if(needsTaskAdmission||needsHistoryChoice||needsBoundGrants||sealLegacyHistory){db.exec('BEGIN IMMEDIATE');try{
  if(needsHistoryChoice)db.exec("ALTER TABLE chat_members ADD COLUMN history_shared INTEGER NOT NULL DEFAULT 1 CHECK(history_shared IN (0,1))");
  // Cutoff zero cannot distinguish initial admission from no-history readmission
  // in a message-empty chat. V1 inferred this flag and is also ambiguous.
  // Retain data/current bound grants; unbound history needs a new explicit choice.
  if(needsHistoryChoice||sealLegacyHistory)db.exec("UPDATE chat_members SET history_shared=0");
  if(needsTaskAdmission)db.exec("ALTER TABLE chat_members ADD COLUMN task_admission TEXT NOT NULL DEFAULT ''");
  if(needsTaskAdmission||needsHistoryChoice||needsBoundGrants)for(const row of db.prepare('SELECT chat_id,user_id FROM chat_members').all())db.prepare('UPDATE chat_members SET task_admission=? WHERE chat_id=? AND user_id=?').run(crypto.randomUUID(),row.chat_id,row.user_id);
  db.prepare("INSERT INTO metadata(key,value) VALUES ('task_admission_recovery_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(admissionRecovery);
  db.prepare("INSERT INTO metadata(key,value) VALUES ('task_admission_policy_version','0') ON CONFLICT(key) DO UPDATE SET value='0'").run();
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}}
 const collaboration=require('./collaboration.cjs').createCollaborationStore(db,{secret,now,capacity,canAccess:gameAccess,ended:chat=>!db.prepare('SELECT id FROM chats WHERE id=? AND ended_at IS NULL').get(chat),audience:chat=>(chat==='family'?[...allowedIds]:db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chat).map(row=>row.user_id)).filter(id=>allowedIds.has(id)),admission:(chat,user)=>member(chat,user)?.task_admission??null,historyShared:(chat,user)=>member(chat,user)?.history_shared===1,canManage:(chat,user)=>chat==='family'?!!(invitations.account(user)?.owner||invitations.account(user)?.admin):db.prepare('SELECT owner_id FROM chats WHERE id=?').get(chat)?.owner_id===user||!!member(chat,user)?.moderator,profileName:user=>invitations.account(user)?.name||db.prepare('SELECT name FROM people WHERE user_id=?').get(user)?.name||'Chat member'});
 if(db.prepare("SELECT value FROM metadata WHERE key='task_admission_policy_version'").get()?.value!=='2'){db.exec('BEGIN IMMEDIATE');try{
  // The protected chat owner cannot be removed/readmitted. Bind only their
  // existing recipient rows to this provably continuous admission. Do not infer
  // another member's history choice or manufacture a missing recipient grant.
  db.prepare("UPDATE fw_task_members SET admission=(SELECT m.task_admission FROM fw_task_lists l JOIN chats c ON c.id=l.chat_id JOIN chat_members m ON m.chat_id=c.id AND m.user_id=fw_task_members.user_id WHERE l.id=fw_task_members.list_id AND c.owner_id=fw_task_members.user_id) WHERE EXISTS (SELECT 1 FROM fw_task_lists l JOIN chats c ON c.id=l.chat_id JOIN chat_members m ON m.chat_id=c.id AND m.user_id=fw_task_members.user_id WHERE l.id=fw_task_members.list_id AND c.owner_id=fw_task_members.user_id)").run();
  collaboration.accessChanged();db.prepare("INSERT INTO metadata(key,value) VALUES ('task_admission_policy_version','2') ON CONFLICT(key) DO UPDATE SET value='2'").run();db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}}
 function prune(){require('./recovery-copies.cjs').cleanupRecoveryCopies(dir,{now});const cutoff=now()-RETENTION_MS;whiteboards.prune();poker.expire(cutoff);games.prune(cutoff);db.prepare('DELETE FROM messages WHERE received_at <= ?').run(cutoff);db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.prepare('DELETE FROM fw_game_events WHERE created_at <= ?').run(cutoff);
  for(const c of db.prepare('SELECT id FROM chats WHERE ended_at <= ?').all(cutoff)){for(const f of db.prepare('SELECT id FROM file_chats WHERE chat_id=?').all(c.id))fs.rmSync(path.join(dir,'files',f.id),{force:true});db.prepare('DELETE FROM file_chats WHERE chat_id=?').run(c.id);db.prepare('DELETE FROM messages WHERE chat_id=?').run(c.id);db.prepare('DELETE FROM chat_members WHERE chat_id=?').run(c.id);db.prepare('DELETE FROM chat_reads WHERE chat_id=?').run(c.id);db.prepare('DELETE FROM chats WHERE id=?').run(c.id);}
  for(const name of fs.readdirSync(path.join(dir,'files'))){const file=path.join(dir,'files',name);if(fs.statSync(file).mtimeMs<=cutoff)fs.unlinkSync(file);}
  for(const [id,p] of peers)if(now()-p.last>=65000)peers.delete(id);
  share?.prune();browser?.prune();
 }
 let share;prune();const cleanup=setInterval(prune,15*60*1000);cleanup.unref();
 function events(after,chat,user,gameAfter=0,features='') {
  const rows=db.prepare('SELECT seq, id, frame, user_id, received_at,mutation_target,mutation_kind,target_seq,message_kind FROM messages WHERE seq > ? AND received_at > ? AND chat_id=? ORDER BY seq LIMIT 100').all(Math.max(after,member(chat,user)?.after_seq||0),now()-RETENTION_MS,chat);
  let size=0;const packets=[]; for(const row of rows){if(row.mutation_target&&row.target_seq<=member(chat,user).after_seq)continue;size+=row.frame.length;if(size>MAX_BODY&&packets.length)break;packets.push(row);}
  collaboration.processDue();const conversations=chats(user),gameData=games.list(user,gameAfter,features==='fleet-duel-v1'?['connect4','poker','checkers','eights','signal','words','algebra','fleet']:features==='learning-games-v1'?['connect4','poker','checkers','eights','signal','words','algebra']:['connect4','poker','checkers','eights']);return {collaborationVersion:1,taskAccessVersion:collaboration.accessVersion(),tasksVersion:collaboration.version(chat),away:collaboration.awayFor('family',user),epoch,cursor:packets.length?packets.at(-1).seq:after,packets,online:online(),people:people(),name:invitations.account(user)?.name,admin:!!invitations.account(user)?.admin,owner:!!invitations.account(user)?.owner,browserReady:!!browser,chats:conversations,activity:Math.max(0,...conversations.map(c=>c.latest?.seq||0)),games:gameData.games,gameEvents:gameData.events,gameCursor:gameData.cursor};
 }
 const wake=()=>{for(const job of [...waiting])job();};
 const scheduledTasks=setInterval(()=>{if(collaboration.processDue())wake();},30000);scheduledTasks.unref();
 share=new ShareSignaling({now,onEvent:wake});
 const server=http.createServer(async(req,res)=> {
  try {
   const url=new URL(req.url,'http://localhost');
   if(url.pathname==='/health')return finish(res,200,{ok:true,service:'FamilyWire',protocol:2,calendar:2});
   refreshInvites();const presented=Buffer.from(req.headers.authorization||'');let userId,authenticatedToken;
   for(const [token,member] of members){const expected=Buffer.from('Bearer '+token);if(presented.length===expected.length&&crypto.timingSafeEqual(presented,expected)){userId=member;authenticatedToken=token;}}
   if(!userId)return finish(res,401,{error:'Invite code does not match'});
   const device=req.headers['x-device']; if(!UUID.test(device||''))return finish(res,400,{error:'Invalid device'});
   let name=Buffer.from(req.headers['x-name']||'','base64').toString('utf8').replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,32)||'Family';
   if(name.toLowerCase()==='family')return finish(res,400,{error:'Family is reserved for the shared room. Choose another name.'});
   const token=authenticatedToken,claim=db.prepare('SELECT * FROM invite_claims WHERE token=?').get(token);
   if(invites.length&&claim.device_id&&claim.device_id!==device)return finish(res,409,{error:'This code is already assigned to another device'});
   const previousToken=req.headers['x-previous-token'];if(previousToken&&previousToken!==token&&invitations.account(members.get(previousToken))?.owner)return finish(res,409,{error:'The owner must reassign credentials through administration'});
   if(previousToken&&previousToken!==token){const previous=db.prepare('SELECT * FROM invite_claims WHERE token=?').get(previousToken);if(!previous||previous.device_id!==device)return finish(res,403,{error:'Previous assignment cannot be released'});const fresh=crypto.randomUUID();db.exec('BEGIN');try{db.prepare('UPDATE invite_claims SET device_id=? WHERE token=?').run(device,token);db.prepare('UPDATE invite_claims SET device_id=NULL,user_id=? WHERE token=?').run(fresh,previousToken);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}db.prepare('INSERT OR IGNORE INTO fw_accounts(user_id,name) VALUES (?,?)').run(fresh,'');refreshInvites();wake();}
   else if(invites.length&&!claim.device_id)db.prepare('UPDATE invite_claims SET device_id=? WHERE token=?').run(device,token);
   const requestChat=req.headers['x-chat']||'family',requestAdmission=member(requestChat,userId)?.task_admission;
   function stillAuthenticated(){const live=invitations.resolve(authenticatedToken);return !!live&&live.user_id===userId&&(!live.device_id||live.device_id===device);}
   async function authenticatedRead(max){const bytes=await read(req,max);if(!stillAuthenticated()||!requestAdmission||member(requestChat,userId)?.task_admission!==requestAdmission){const e=new Error('Invitation revoked');e.status=403;throw e;}return bytes;}
   name=invitations.name(userId,name);const prior=db.prepare('SELECT name FROM people WHERE user_id=?').get(userId);
   db.prepare('INSERT INTO people(user_id,name,last_seen) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name,last_seen=excluded.last_seen').run(userId,name,now());
   peers.set(device,{name,last:now(),userId});
   if(req.method==='GET'&&url.pathname==='/join'){peers.set(device,{name,last:now(),userId});wake();return finish(res,200,{protocol:2,userId,name,admin:!!invitations.account(userId)?.admin,owner:!!invitations.account(userId)?.owner,browserReady:!!browser,collaborationVersion:1,taskAccessVersion:collaboration.accessVersion(),ownAway:collaboration.away(userId),roomSecret:secret,people:people(),chats:chats(userId)});}
   if(url.pathname.startsWith('/retro/transfers'))return req.method==='GET'&&url.pathname==='/retro/transfers'?finish(res,200,{transfers:[]}):finish(res,404,{error:'Game file sharing is not enabled on this server.'});
   if(url.pathname.startsWith('/retro/'))return require('./retro-http.cjs').retroHTTP({req,url,userId,chat:requestChat,rooms:retroRooms,saves:retroSaves,binary:(status,bytes)=>{res.writeHead(status,{'Content-Type':'application/octet-stream','Content-Length':bytes.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(bytes);},read:authenticatedRead,guard:()=>{if(!stillAuthenticated()||member(requestChat,userId)?.task_admission!==requestAdmission)throw Object.assign(Error('Game membership changed'),{status:403});},reply:(status,value)=>finish(res,status,value)});
   if(url.pathname.startsWith('/browser/')){
    const reply=(status,value)=>finish(res,status,{...value,serverNow:now()});
    if(!browser)return reply(404,{error:'Shared browser unavailable'});
    const route=url.pathname.match(/^\/browser\/([a-f0-9-]{36})\/(state|join|act|input|pending|accept|capture|leave|end|connection|signals|signal|document|live-frame|live-stop)$/i);
    try{
     if(req.method==='GET'&&url.pathname==='/browser/rooms')return reply(200,browser.list(url.searchParams.get('chatId')||'family',userId));
     if(req.method==='POST'){
      const body=JSON.parse((await authenticatedRead(route?.[2]==='live-frame'?3*1024*1024+8192:8192)).toString()||'{}');if(!stillAuthenticated())return reply(403,{error:'Invitation revoked'});refreshInvites();
      if(url.pathname==='/browser/start')return reply(200,browser.start(body.chatId,userId,body.hostInputVersion,body.hostLiveVersion));
      if(!route)return reply(404,{error:'Shared browser action unavailable'});const [,id,op]=route;
      const result=op==='live-stop'?browser.liveStop(id,userId):op==='live-frame'?browser.livePublish(id,userId,body):op==='document'?browser.document(id,userId,body):op==='signal'?browser.signal(id,userId,body):op==='join'?browser.join(id,userId,body.hostLiveVersion):op==='act'?browser.act(id,userId,body):op==='input'?browser.queue(id,userId,body):op==='accept'?browser.accept(id,userId,body.ticketId,body.noticeEnvelope):op==='capture'?browser.capture(id,userId,body.tabId,body.metadata):op==='leave'?browser.leave(id,userId):op==='end'?browser.end(id,userId):null;if(!result)return reply(404,{error:'Shared browser action unavailable'});return reply(200,result);
     }
     if(req.method==='GET'&&route){const [,id,op]=route;if(op==='live-frame'){const tabId=url.searchParams.get('tabId');if(url.searchParams.has('afterSequence'))await browser.liveWait(id,userId,tabId,Number(url.searchParams.get('afterSequence')));if(!stillAuthenticated())return reply(403,{error:'Invitation revoked'});refreshInvites();return reply(200,browser.liveGet(id,userId,tabId));}if(op==='connection')return reply(200,{connection:browser.connection(id,userId)});if(op==='signals')return reply(200,browser.signals(id,userId,Number(url.searchParams.get('after')||0)));if(op==='state')return reply(200,browser.snapshot(id,userId));if(op==='pending'){if(url.searchParams.get('wait')==='1')await browser.pendingWait(id,userId);if(!stillAuthenticated())return reply(403,{error:'Invitation revoked'});refreshInvites();return reply(200,browser.pendingFor(id,userId));}}
     return reply(404,{error:'Shared browser action unavailable'});
    }catch(e){return reply(e.status||409,{error:e.message});}
   }
   if(req.method==='GET'&&url.pathname==='/admin/members')return finish(res,200,invitations.list(userId));
   if(req.method==='POST'&&(url.pathname.startsWith('/admin/')||url.pathname==='/profile/name')){
    const body=JSON.parse((await authenticatedRead(4096)).toString()||'{}');try{let result;
     const operation=()=>{switch(url.pathname){case '/profile/name':result=invitations.rename(userId,userId,body.name);break;
      case '/admin/invitations/generate':result=invitations.generate(userId,body.assignedTo||'');break;
      case '/admin/invitations/code':result=invitations.code(userId,body.id);break;
      case '/admin/invitations/revoke':result=invitations.revoke(userId,body.id);break;
      case '/admin/members/rename':result=invitations.rename(userId,body.userId,body.name);break;
      case '/admin/members/role':result=invitations.role(userId,body.userId,body.enabled);break;
      case '/admin/members/delete':result=invitations.remove(userId,body.userId,body);break;
      default:throw new Error('Unknown administration action');}return result;};result=url.pathname==='/profile/name'?operation():invitations.perform(userId,url.pathname,body,operation);
     refreshInvites();wake();return finish(res,200,result);
    }catch(e){return finish(res,e.status||409,{error:e.message});}
   }
   if(req.method==='GET'&&url.pathname==='/learning'){try{return finish(res,200,learning.get(userId,Number(url.searchParams.get('offset')||0)));}catch(e){return finish(res,409,{error:e.message});}}
   const learningAction=url.pathname.match(/^\/learning\/(spanish\/(start|answer|next|review)|algebra\/(start|act))$/);
   if(req.method==='POST'&&learningAction){const body=JSON.parse((await authenticatedRead(4096)).toString()||'{}');try{return finish(res,200,learning.dispatch(userId,learningAction[1],body));}catch(e){return finish(res,409,{error:e.message});}}
   if(req.method==='GET'&&url.pathname==='/chips')return finish(res,200,chipWallet.account(userId));
   if(req.method==='POST'&&url.pathname==='/chips/reset'){try{return finish(res,200,chipWallet.reset(userId));}catch(e){return finish(res,409,{error:e.message});}}
   if(req.method==='POST'&&url.pathname==='/games/classic/invite'){
    const body=JSON.parse((await authenticatedRead(2048)).toString());try{return finish(res,200,classic.create(body.kind,body.chatId,userId,body.targetIds));}catch(e){return finish(res,409,{error:e.message});}
   }
   const classicAction=url.pathname.match(/^\/games\/classic\/([a-f0-9-]{36})\/(accept|add|start|act|close)$/i);
   if(req.method==='POST'&&classicAction){const [,id,action]=classicAction,body=JSON.parse((await authenticatedRead(2048)).toString()||'{}');
    try{return finish(res,200,action==='add'?classic.add(id,userId,body.targetId):action==='accept'?classic.accept(id,userId):action==='start'?classic.start(id,userId,body):action==='act'?classic.act(id,userId,body):classic.close(id,userId));}catch(e){return finish(res,e.message==='Game access denied'?403:409,{error:e.message});}}
   if(req.method==='POST'&&url.pathname==='/games/poker/invite'){
    const body=JSON.parse((await authenticatedRead(2048)).toString());try{return finish(res,200,poker.create(body.chatId,userId,body.targetIds));}catch(e){return finish(res,409,{error:e.message});}
   }
   const pokerAction=url.pathname.match(/^\/games\/poker\/([a-f0-9-]{36})\/(accept|add|start|act|close)$/i);
   if(req.method==='POST'&&pokerAction){const [,id,action]=pokerAction,body=JSON.parse((await authenticatedRead(2048)).toString()||'{}');
    try{return finish(res,200,action==='accept'?poker.accept(id,userId):action==='add'?poker.add(id,userId,body.targetId):action==='start'?poker.start(id,userId):action==='act'?poker.act(id,userId,body.kind,body.amount,body.revision):poker.close(id,userId));}catch(e){return finish(res,e.message==='Game access denied'?403:409,{error:e.message});}}
   if(req.method==='POST'&&url.pathname==='/games/connect4/invite'){
    const body=JSON.parse((await authenticatedRead(1024)).toString());try{return finish(res,200,games.create(body.chatId,userId,body.targetId));}catch(e){return finish(res,409,{error:e.message});}
   }
   const gameAction=url.pathname.match(/^\/games\/([a-f0-9-]{36})\/(accept|move|close|reset-score)$/i);
   if(req.method==='POST'&&gameAction){const [,id,action]=gameAction,body=action==='move'?JSON.parse((await authenticatedRead(1024)).toString()):{};
    try{return finish(res,200,action==='accept'?games.accept(id,userId):action==='move'?games.move(id,userId,body.column,body.expectedMoves):action==='reset-score'?games.resetScore(id,userId):games.close(id,userId));}catch(e){return finish(res,e.message==='Game access denied'?403:409,{error:e.message});}}
   if(req.method==='GET'&&url.pathname==='/share/ice'){
    const callId=url.searchParams.get('callId');if(!UUID.test(callId||'')||!share.callFor(callId,userId))return finish(res,403,{error:'Share is unavailable'});
    return finish(res,200,{iceServers:[{urls:'stun:stun.cloudflare.com:3478'}],turnReady:false});
   }
   if(req.method==='GET'&&url.pathname==='/share/events'){
    const after=Number(url.searchParams.get('after')||0);if(!Number.isSafeInteger(after)||after<0)return finish(res,400,{error:'Invalid cursor'});
    const reply=()=>{if(!stillAuthenticated())return finish(res,403,{error:'Invitation revoked'});const items=share.eventsFor(userId,after);finish(res,200,{events:items,cursor:items.at(-1)?.seq||after});};
    if(share.eventsFor(userId,after).length||url.searchParams.get('wait')==='0')return reply();
    let timer;const complete=()=>{clearTimeout(timer);waiting.delete(complete);reply();};waiting.add(complete);timer=setTimeout(complete,20000);res.on('close',()=>{clearTimeout(timer);waiting.delete(complete);});return;
   }
   if(req.method==='POST'&&url.pathname==='/share/end-all'){share.endUser(userId);return finish(res,200,{ok:true});}
   if(req.method==='POST'&&url.pathname==='/chats'){
    const body=JSON.parse((await authenticatedRead(8192)).toString()),ids=[...new Set([userId,...(Array.isArray(body.members)?body.members:[])])];
    if(ids.length<2||ids.some(id=>!allowedIds.has(id)))return finish(res,400,{error:'Select an available family member'});
    const id=crypto.randomUUID(),title=typeof body.name==='string'?body.name.trim().slice(0,64):'Private chat';db.exec('BEGIN IMMEDIATE');try{db.prepare('INSERT INTO chats(id,name,owner_id) VALUES (?,?,?)').run(id,title||'Private chat',userId);for(const person of ids)db.prepare('INSERT INTO chat_members(chat_id,user_id,task_admission) VALUES (?,?,?)').run(id,person,crypto.randomUUID());collaboration.admissionChanged(id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}wake();return finish(res,200,{id,taskAccessVersion:collaboration.accessVersion(),chats:chats(userId)});
   }
   const action=url.pathname.match(/^\/chats\/([a-f0-9-]{36})\/(rename|add|remove|moderator|end)$/i);
   if(req.method==='POST'&&action){const [,id,operation]=action;let c=db.prepare('SELECT * FROM chats WHERE id=?').get(id);if(!c||!member(id,userId))return finish(res,403,{error:'Chat access denied'});if(c.ended_at)return finish(res,409,{error:'Chat has ended'});if(c.owner_id!==userId&&!member(id,userId).moderator)return finish(res,403,{error:'Chat owner or moderator required'});const body=JSON.parse((await authenticatedRead(8192)).toString());
    // Body uploads can yield while the owner ends the chat or revokes this role.
    // Re-read current authority immediately before the synchronous mutations.
    c=db.prepare('SELECT * FROM chats WHERE id=?').get(id);const liveMembership=member(id,userId);
    if(!stillAuthenticated()||!c||!liveMembership)return finish(res,403,{error:'Chat access denied'});
    if(c.ended_at)return finish(res,409,{error:'Chat has ended'});
    if(c.owner_id!==userId&&!liveMembership.moderator)return finish(res,403,{error:'Chat owner or moderator required'});
    if(operation==='rename'){if(typeof body.name!=='string'||!body.name.trim()||body.name.length>64)return finish(res,400,{error:'Name must be 1–64 characters'});db.prepare('UPDATE chats SET name=?,custom_name=1 WHERE id=?').run(body.name.trim(),id);}
    if(operation==='add'){if(!allowedIds.has(body.userId)||typeof body.shareHistory!=='boolean')return finish(res,400,{error:'Invalid member or history choice'});const seq=body.shareHistory?0:db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM messages').get().seq;db.exec('BEGIN IMMEDIATE');try{const added=db.prepare('INSERT OR IGNORE INTO chat_members(chat_id,user_id,after_seq,history_shared,task_admission) VALUES (?,?,?,?,?)').run(id,body.userId,seq,body.shareHistory?1:0,crypto.randomUUID());if(added.changes)collaboration.admissionChanged(id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}}
    if(operation==='moderator'){if(c.owner_id!==userId)return finish(res,403,{error:'Only the chat owner can assign moderators'});if(body.userId===c.owner_id||!member(id,body.userId)||typeof body.enabled!=='boolean')return finish(res,400,{error:'Invalid moderator'});db.prepare('UPDATE chat_members SET moderator=? WHERE chat_id=? AND user_id=?').run(body.enabled?1:0,id,body.userId);}
    if(operation==='remove'){const target=member(id,body.userId);if(!target||body.userId===c.owner_id||(target.moderator&&c.owner_id!==userId))return finish(res,403,{error:'The owner is protected; only the owner can remove a moderator'});poker.endForChat(id,userId);classic.endForChat(id,userId);db.exec('BEGIN IMMEDIATE');try{collaboration.revoke(id,body.userId);whiteboards.revoke(id,body.userId);db.prepare('DELETE FROM chat_members WHERE chat_id=? AND user_id=?').run(id,body.userId);db.prepare('DELETE FROM chat_reads WHERE chat_id=? AND user_id=?').run(id,body.userId);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}share.endChat(id);games.endForChat(id,userId);}
    if(operation==='end'){poker.endForChat(id,userId);classic.endForChat(id,userId);db.exec('BEGIN IMMEDIATE');try{calendar.endChat(id);db.prepare('UPDATE chats SET ended_at=? WHERE id=?').run(now(),id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}share.endChat(id);games.endForChat(id,userId);}wake();return finish(res,200,{taskAccessVersion:collaboration.accessVersion(),chats:chats(userId)});
   }
   if(url.pathname==='/away'){
    try{if(req.method==='GET')return finish(res,200,collaboration.away(userId));if(req.method==='POST'){const body=JSON.parse((await authenticatedRead(4096)).toString());if(!UUID.test(body.actionId||''))return finish(res,400,{error:'Invalid Away change identifier'});const result=collaboration.setAway(userId,body);wake();return finish(res,200,result);}return finish(res,405,{error:'Unsupported Away action'});}catch(error){return finish(res,error.status||400,{error:error.status?error.message:'Invalid Away request'});}
   }
   if(req.method==='GET'&&url.pathname==='/calendar/reminders')return finish(res,200,{reminders:[...calendar.notices(userId),...calendar.personalDue(userId)]});
   if(url.pathname==='/calendar/imports'&&req.method==='POST'){
    try{const body=JSON.parse((await authenticatedRead(262144)).toString());return finish(res,200,calendarShares.act(userId,body));}catch(error){return finish(res,error.status||400,{error:error.status?error.message:'Invalid import sharing request'});}
   }
   const chat=req.headers['x-chat']||'family',membership=member(chat,userId),conversation=db.prepare('SELECT * FROM chats WHERE id=?').get(chat);
   if(!conversation||!membership)return finish(res,403,{error:'Chat access denied'});
   if(req.method==='GET'&&url.pathname==='/calendar/export')return finish(res,200,calendar.exported(chat,userId,url.searchParams.get('format')||'ics'));
   if(req.method==='POST'&&url.pathname==='/calendar/import-preview'){const body=JSON.parse((await authenticatedRead(6*1024*1024)).toString());try{return finish(res,200,calendar.previewImport(chat,userId,body.text));}catch(e){return finish(res,e.status||400,{error:e.message});}}
   if(req.method==='GET'&&url.pathname==='/calendar/destinations')return finish(res,200,calendar.destinations(chat,userId));
   if(req.method==='GET'&&url.pathname==='/calendar/personal')return finish(res,200,calendar.personal(chat,userId,url.searchParams.get('all')==='1'));
   if(url.pathname==='/calendar'){
    try{if(req.method==='GET')return finish(res,200,{...calendar.list(chat,userId),importedEvents:calendarShares.list(chat,userId)});if(req.method==='POST'){const body=JSON.parse((await authenticatedRead(6*1024*1024)).toString());const result=calendar.act(chat,userId,body);if(['create','edit','cancel','instance-edit','instance-cancel','transfer','import'].includes(body.type))wake();return finish(res,200,result);}return finish(res,405,{error:'Unsupported calendar action'});}catch(error){return finish(res,error.status||400,{error:error.status?error.message:'Invalid calendar request'});}
   }
   if(url.pathname==='/tasks'||url.pathname==='/tasks/history'){
    try{if(req.method==='GET'){const result=url.pathname==='/tasks/history'?collaboration.history(chat,userId,url.searchParams.get('listId'),Number(url.searchParams.get('offset')||0)):collaboration.list(chat,userId);return finish(res,200,result);}if(req.method==='POST'&&url.pathname==='/tasks'){const body=JSON.parse((await authenticatedRead(16384)).toString());const result=collaboration.act(chat,userId,body);wake();return finish(res,200,result);}return finish(res,405,{error:'Unsupported Tasks action'});}catch(error){return finish(res,error.status||400,{error:error.status?error.message:'Invalid Tasks request'});}
   }
   if(url.pathname.startsWith('/boards/')){
    try{
     if(req.method==='POST'&&url.pathname==='/boards/open'){await authenticatedRead(128);const board=whiteboards.open(chat,userId);whiteboards.compatible(board.id,chat,userId,req.headers['x-whiteboard-features']);return finish(res,200,board);}
     const boardRoute=url.pathname.match(/^\/boards\/([a-f0-9-]{36})\/(operations|invite|leave|recover|assets\/([a-f0-9-]{36}))$/i);
     if(!boardRoute)return finish(res,404,{error:'Whiteboard route not found'});const [,boardId,operation,assetId]=boardRoute;const compatible=()=>whiteboards.compatible(boardId,chat,userId,req.headers['x-whiteboard-features']);compatible();
     if(operation==='operations'&&req.method==='GET')return finish(res,200,whiteboards.list(boardId,chat,userId,Number(url.searchParams.get('after')||0)));
     if(operation==='operations'&&req.method==='POST'){const body=JSON.parse((await authenticatedRead(196608)).toString());compatible();return finish(res,200,whiteboards.append(boardId,chat,userId,body));}
     if(operation==='recover'&&req.method==='POST'){const body=JSON.parse((await authenticatedRead(256)).toString());compatible();return finish(res,200,whiteboards.recover(boardId,chat,userId,body));}
     if(operation==='invite'&&req.method==='POST'){const body=JSON.parse((await authenticatedRead(4096)).toString());compatible();return finish(res,200,whiteboards.invite(boardId,chat,userId,body.userIds));}
     if(operation==='leave'&&req.method==='POST'){const body=JSON.parse((await authenticatedRead(256)).toString());compatible();return finish(res,200,whiteboards.leave(boardId,chat,userId,body.transferTo));}
     if(assetId&&req.method==='PUT'){const bytes=await authenticatedRead(2*1024*1024+28);compatible();return finish(res,200,whiteboards.putAsset(boardId,chat,userId,assetId,bytes));}
     if(assetId&&req.method==='GET'){const file=whiteboards.getAsset(boardId,chat,userId,assetId);res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':fs.statSync(file).size,'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);return;}
     return finish(res,405,{error:'Unsupported whiteboard action'});
    }catch(error){return finish(res,error.status||400,{error:error.status?error.message:'Invalid whiteboard request'});}
   }
   if(req.method==='POST'&&url.pathname==='/share/start'){
    const participants=chat==='family'?[]:db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chat).map(row=>row.user_id);
    if(conversation.ended_at||participants.length!==2||!participants.includes(userId))return finish(res,403,{error:'Open an active private chat to share your screen'});
    const target=participants.find(id=>id!==userId);try{const call=share.start(chat,userId,target);return finish(res,200,{callId:call.id,target});}catch(e){return finish(res,409,{error:e.message});}
   }
   if(req.method==='POST'&&url.pathname==='/share/signal'){
    const body=JSON.parse((await authenticatedRead(20000)).toString());if(!UUID.test(body.callId||'')||typeof body.kind!=='string')return finish(res,400,{error:'Invalid share signal'});
    try{share.send(body.callId,chat,userId,body.kind,body.payload);return finish(res,200,{ok:true});}catch(e){return finish(res,403,{error:e.message});}
   }
   if(req.method==='POST'&&url.pathname==='/read'){
    const body=JSON.parse((await authenticatedRead(128)).toString());if(!Number.isSafeInteger(body.seq)||body.seq<0)return finish(res,400,{error:'Invalid read position'});
    const latest=db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM messages WHERE chat_id=? AND mutation_target IS NULL').get(chat).seq;
    const seq=Math.max(membership.after_seq,Math.min(body.seq,latest));
    db.prepare('INSERT INTO chat_reads(chat_id,user_id,last_seq) VALUES (?,?,?) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_seq=MAX(last_seq,excluded.last_seq)').run(chat,userId,seq);
    wake();return finish(res,200,{taskAccessVersion:collaboration.accessVersion(),chats:chats(userId)});
   }
   if(conversation.ended_at&&(req.method==='POST'||req.method==='PUT'))return finish(res,409,{error:'Chat has ended'});
   if(req.method==='GET'&&url.pathname==='/events') {
    let after=Number(url.searchParams.get('after')||0),gameAfter=Number(url.searchParams.get('gameAfter')||0);if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(gameAfter)||gameAfter<0)return finish(res,400,{error:'Invalid cursor'});
    const resync=url.searchParams.get('epoch')!==epoch;if(resync)after=0;
    const joined=!peers.has(device);peers.set(device,{name,last:now(),userId});
    if(joined||prior?.name!==name)wake();
    const data=events(after,chat,userId,gameAfter,req.headers['x-familywire-features']);if(data.packets.length||data.gameEvents.length||joined||resync||data.activity>Number(url.searchParams.get('activity')||0)||(url.searchParams.has('tasksVersion')&&data.tasksVersion>Number(url.searchParams.get('tasksVersion')||0)))return finish(res,200,data);
    let timer;const complete=()=>{clearTimeout(timer);waiting.delete(complete);if(!stillAuthenticated()||!allowedIds.has(userId)||!member(chat,userId))return finish(res,403,{error:'Chat access denied'});finish(res,200,events(after,chat,userId,gameAfter,req.headers['x-familywire-features']));};
    waiting.add(complete);timer=setTimeout(complete,25000);res.on('close',()=>{clearTimeout(timer);waiting.delete(complete);});return;
   }
   const mutation=url.pathname.match(/^\/messages\/([a-f0-9-]{36})\/(edit|delete)$/i);
   if(req.method==='POST'&&mutation){const [,targetId,kind]=mutation,target=db.prepare('SELECT * FROM messages WHERE id=? AND mutation_target IS NULL').get(targetId);if(!target||target.deleted||target.user_id!==userId||target.chat_id!==chat||target.received_at<=now()-RETENTION_MS||target.seq<=membership.after_seq)return finish(res,403,{error:'Only the author can change this message'});const body=JSON.parse((await authenticatedRead(MAX_BODY)).toString());if(!UUID.test(body.id||'')||typeof body.frame!=='string'||body.frame.length>MAX_BODY||!/^[A-Za-z0-9+/]+=*$/.test(body.frame))return finish(res,400,{error:'Invalid change'});if(db.prepare('SELECT id FROM messages WHERE id=?').get(body.id))return finish(res,409,{error:'Change ID already exists'});capacity(body.frame.length*(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id=? OR mutation_target=?').get(targetId,targetId).n+3));db.exec('BEGIN');try{db.prepare('UPDATE messages SET frame=?,deleted=? WHERE id=? OR mutation_target=?').run(body.frame,kind==='delete'?1:0,targetId,targetId);db.prepare('INSERT INTO messages(id,frame,user_id,received_at,chat_id,mutation_target,mutation_kind,target_seq,message_kind) VALUES (?,?,?,?,?,?,?,?,?)').run(body.id,body.frame,userId,target.received_at,chat,targetId,kind,target.seq,target.message_kind||'human');db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}if(kind==='delete'){for(const f of db.prepare('SELECT id FROM file_chats WHERE chat_id=? AND message_seq=?').all(chat,target.seq))fs.rmSync(path.join(dir,'files',f.id),{force:true});db.prepare('DELETE FROM file_chats WHERE chat_id=? AND message_seq=?').run(chat,target.seq);}wake();return finish(res,200,{ok:true});}
   if(req.method==='POST'&&url.pathname==='/messages') {
    const body=JSON.parse((await authenticatedRead(MAX_BODY)).toString());
    if(!UUID.test(body.id||'')||typeof body.frame!=='string'||body.frame.length>MAX_BODY||!/^[A-Za-z0-9+/]+=*$/.test(body.frame))return finish(res,400,{error:'Invalid message'});
    if(body.file && (!UUID.test(body.file)||!fs.existsSync(path.join(dir,'files',body.file))||(db.prepare('SELECT chat_id FROM file_chats WHERE id=?').get(body.file)?.chat_id||'family')!==chat))return finish(res,400,{error:'Attachment missing'});
    const existing=db.prepare('SELECT user_id,chat_id FROM messages WHERE id=?').get(body.id);if(existing&&(existing.user_id!==userId||existing.chat_id!==chat))return finish(res,409,{error:'Message ID belongs to another member or chat'});
    if(!stillAuthenticated()||!gameAccess(chat,userId))return finish(res,403,{error:'Chat access denied'});if(db.prepare('SELECT ended_at FROM chats WHERE id=?').get(chat)?.ended_at)return finish(res,409,{error:'Chat has ended'});if(!existing)capacity(body.frame.length*3+8192);db.exec('BEGIN IMMEDIATE');try{const received=now();db.prepare('INSERT OR IGNORE INTO messages(id,frame,user_id,received_at,chat_id) VALUES (?,?,?,?,?)').run(body.id,body.frame,userId,received,chat);const seq=db.prepare('SELECT seq FROM messages WHERE id=?').get(body.id).seq;if(body.file)db.prepare('UPDATE file_chats SET message_seq=? WHERE id=?').run(seq,body.file);if(!existing)collaboration.replyToHuman(chat,{id:body.id,userId,seq,time:received});db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}wake();return finish(res,200,{ok:true});
   }
   const match=url.pathname.match(/^\/files\/([a-f0-9-]{36})$/i);
   if(match) {
    const file=path.join(dir,'files',match[1]);
    const owner=db.prepare('SELECT chat_id,message_seq FROM file_chats WHERE id=?').get(match[1]);if((owner&&owner.chat_id!==chat)||(!owner&&fs.existsSync(file)&&chat!=='family'))return finish(res,403,{error:'Attachment access denied'});
    if(req.method==='PUT') {
     const bytes=await authenticatedRead(MAX_FILE);if(bytes.length<28)return finish(res,400,{error:'Invalid file'});
     // Immutable upload IDs make retry safe; writes complete before messages reference them.
     if(!fs.existsSync(file)){capacity(bytes.length+8192);const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,bytes);fs.renameSync(temp,file);}
     db.prepare('INSERT OR IGNORE INTO file_chats(id,chat_id) VALUES (?,?)').run(match[1],chat);return finish(res,200,{ok:true});
    }
    if(req.method==='GET'){if(membership.after_seq>0&&(!owner?.message_seq||owner.message_seq<=membership.after_seq))return finish(res,403,{error:'Attachment history not shared'});
     if(!fs.existsSync(file)||fs.statSync(file).mtimeMs<=now()-RETENTION_MS)return finish(res,404,{error:'File no longer stored on server'});
     res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':fs.statSync(file).size,'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);return;}
   }
   finish(res,404,{error:'Not found'});
  } catch(e) {finish(res,e.status||500,{error:e.status===413?'Maximum size exceeded':e.status===507?'FamilyWire storage is full; try again after older content expires':'Request failed'});}
 });
 server.pruneNow=prune;server.requestTimeout=120000; server.on('close',()=>{clearInterval(cleanup);clearInterval(scheduledTasks);clearInterval(retroTimer);retroRooms.close();for(const job of waiting)job();share.close();browser?.close();db.close();});
 return server;
}
if(require.main===module&&process.env.BACKEND_URL){require('./proxy.cjs').createProxy(process.env.BACKEND_URL).listen(Number(process.env.PORT||45831),'0.0.0.0');}
else if(require.main===module){const server=createRelay({secret:process.env.ROOM_SECRET,invites:(process.env.INVITE_CODES||'').split(',').map(s=>s.trim()).filter(Boolean),ownerUserId:process.env.ADMIN_OWNER_USER_ID||'',dir:process.env.DATA_DIR||path.join(__dirname,'data')});server.listen(Number(process.env.PORT||45831),'0.0.0.0',()=>console.log('FamilyWire relay listening'));}
module.exports={createRelay};
