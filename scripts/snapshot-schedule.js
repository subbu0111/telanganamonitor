'use strict';
const IST_OFFSET=19800000;
function slotHours(date){
  if(date<'2026-12-16')return [0,4,8,12,16,20];
  if(date==='2026-12-16')return [0,4,8,12,18,22];
  return [6,10,14,18,22];
}
function slotFor(ms){
  if(!Number.isFinite(ms))return null;
  const local=new Date(ms+IST_OFFSET);
  const date=local.toISOString().slice(0,10);
  const hours=slotHours(date);
  const hour=hours.findLast(h=>h<=local.getUTCHours());
  return hour===undefined?null:{date,hour,key:date+'-'+String(hour).padStart(2,'0')};
}
module.exports={slotHours,slotFor};
