import { db } from './db';
import { AppError } from './security';

// A newly connected sheet can use its only account automatically. With more
// than one account the administrator must make an explicit sender choice.
export async function singleSimpleSender(organizationId:string){
  const accounts=await db.sender.findMany({where:{organizationId,provider:'WEB'},orderBy:{createdAt:'asc'},take:2});
  return accounts.length===1?accounts[0]:null;
}

export async function selectedSimpleSender(organizationId:string,accountId?:string){
  if(accountId){
    const account=await db.sender.findFirst({where:{id:accountId,organizationId,provider:'WEB'}});
    if(!account)throw new AppError(404,'WhatsApp account not found.');
    return account;
  }
  const accounts=await db.sender.findMany({where:{organizationId,provider:'WEB'},orderBy:{createdAt:'asc'},take:2});
  if(accounts.length>1)throw new AppError(409,'Choose a WhatsApp account first.','WHATSAPP_ACCOUNT_REQUIRED');
  return accounts[0]||null;
}
