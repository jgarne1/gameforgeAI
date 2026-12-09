'use strict';
const crypto=require('node:crypto');
const CORE_TAGS=require('./shared-retro-runtime.cjs').coreTags;
const LIMITS=Object.freeze({romBytes:16*1024*1024,stateBytes:4*1024*1024,frameChars:6*1024*1024,roomBytes:64*1024*1024,roomSaves:128,libraryGames:200});
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function game(bytes){
 if(!Buffer.isBuffer(bytes))bytes=Buffer.from(bytes);if(bytes.length<16400||bytes.length>LIMITS.romBytes)throw Error('Choose an uncompressed NES, SNES or Game Boy Color cartridge (up to 16 MiB)');
 let system;
 if(bytes.subarray(0,4).equals(Buffer.from([0x4e,0x45,0x53,0x1a]))){const nes2=(bytes[7]&12)===8;if(nes2&&((bytes[9]&15)===15||(bytes[9]>>4)===15))throw Error('This NES 2.0 cartridge size format is not supported yet');const prg=(bytes[4]+(nes2?(bytes[9]&15)*256:0))*16384,chr=(bytes[5]+(nes2?(bytes[9]>>4)*256:0))*8192;if(!prg||16+((bytes[6]&4)?512:0)+prg+chr>bytes.length)throw Error('The NES cartridge is incomplete');system='nes';}
 if(!system&&bytes.length>=32768&&bytes.length<=8*1024*1024&&[0x80,0xc0].includes(bytes[0x143])){let checksum=0;for(let i=0x134;i<=0x14c;i++)checksum=(checksum-bytes[i]-1)&255;if(checksum===bytes[0x14d])system='gbc';}
 if(!system){if(bytes.length%32768===512)bytes=bytes.subarray(512);if(bytes.length%32768===0)for(const off of [0x7fc0,0xffc0,0x40ffc0]){if(off+64>bytes.length)continue;const title=bytes.subarray(off,off+21),sum=bytes.readUInt16LE(off+30),complement=bytes.readUInt16LE(off+28),reset=bytes.readUInt16LE(off+60);if((sum^complement)===65535&&reset>=0x8000&&[0x20,0x21,0x22,0x23,0x25,0x30,0x31,0x32,0x35].includes(bytes[off+21])&&[...title].every(b=>b>=32&&b<=126)){system='snes';break;}}}
 if(!system)throw Error('The file does not have a supported cartridge header. ZIP archives and BIOS files are not imported');return {system,id:digest(bytes),bytes,coreTag:CORE_TAGS[system]};
}
function validateState(bytes){
 bytes=Buffer.from(bytes);if(bytes.length<32||bytes.length>LIMITS.stateBytes||bytes.subarray(0,7).toString()!=='RASTATE'||bytes[7]!==1)throw Error('The save state format is unsupported or exceeds 4 MiB');
 const seen=new Set();let at=8;
 while(at+8<=bytes.length){const name=bytes.toString('latin1',at,at+4),length=bytes.readUInt32LE(at+4);at+=8;if(name==='END '){if(length!==0||at!==bytes.length||!seen.has('MEM '))throw Error('Invalid save state terminator');return bytes;}if(!['MEM ','ACHV','RPLY'].includes(name)||seen.has(name)||length<1||length>bytes.length-at)throw Error('Invalid save state block');seen.add(name);at+=Math.ceil(length/8)*8;if(at>bytes.length)throw Error('Truncated save state block');}
 throw Error('The save state is incomplete');
}
function title(value){if(typeof value!=='string'||!value.trim()||value.length>80||/[\u0000-\u001f\u007f]/.test(value))throw Error('Use a name between 1 and 80 characters');return value.trim();}
module.exports={CORE_TAGS,LIMITS,HASH,UUID,digest,game,validateState,title};
