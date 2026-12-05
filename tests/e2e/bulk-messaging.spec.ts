import {test,expect,type Page,type Route} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {BulkCampaignDetail,BulkMessageStatus,BulkRecipient} from '../../src/lib/bulk-messaging-shared';

const accounts=[
  {id:'bulk-reception',name:'Reception WhatsApp',phone:'+919876543210',status:'CONNECTED',qrCode:null,lastError:null},
  {id:'bulk-notifications',name:'Offers WhatsApp',phone:'+919876543219',status:'CONNECTED',qrCode:null,lastError:null},
];
const iso=()=>new Date().toISOString();
const counts=()=>({PENDING:0,PROCESSING:0,SUBMITTED:0,FAILED:0,UNCERTAIN:0,SKIPPED:0,CANCELLED:0});
function campaign(status:BulkCampaignDetail['status']='DRAFT',statuses:BulkMessageStatus[]=['PENDING','PENDING']):BulkCampaignDetail{
  const recipients=statuses.map((status,index)=>({id:`bulk-message-${index}`,phone:`+91987654321${index+1}`,name:index===0?'Guest, "One"':null,position:index,status,attempts:status==='PENDING'?0:1,submittedAt:status==='SUBMITTED'?iso():null,error:status==='UNCERTAIN'?'Check WhatsApp before sending again.':status==='FAILED'?'The selected account was disconnected.':null}));
  const grouped=counts();recipients.forEach(recipient=>grouped[recipient.status]++);
  return {id:'bulk-saved',name:'Weekend offer',accountId:accounts[0].id,status,recipientCount:recipients.length,counts:grouped,attachment:null,nextSendAt:status==='RUNNING'?new Date(Date.now()+90000).toISOString():null,createdAt:iso(),startedAt:status==='DRAFT'?null:iso(),finishedAt:null,error:null,body:'Hello! Ask us about our weekend stay offer.',recipients};
}
type Config={requestId:string;name:string;accountId:string;recipients:BulkRecipient[];body:string;consent:boolean};
async function workspace(page:Page,options:{campaigns?:BulkCampaignDetail[];connected?:boolean;workerRunning?:boolean;failFirstStart?:boolean;pauseError?:string;deleteError?:string;beforeDelete?:()=>Promise<void>;holdDetail?:(route:Route,detail:BulkCampaignDetail,read:number)=>Promise<boolean>}={}){
  const saved=options.campaigns||[],senderAccounts=accounts.map(account=>({...account,status:options.connected===false?'DISCONNECTED':'CONNECTED'}));
  const requests={created:[] as Config[],multipart:[] as string[],status:[] as {id:string;status:string;consent?:boolean}[],resolved:[] as {id:string;resolution:string}[],retry:[] as string[],deleted:[] as string[],mutations:[] as string[]};
  let failedStart=false,detailReads=0;
  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:{user:{name:'Bulk UI Admin',email:'bulk-ui@example.test'},organization:{id:'bulk-ui',name:'Bulk UI workspace'},workerRunning:options.workerRunning!==false,workerMessage:options.workerRunning===false?'The sending service is offline.':null,whatsappLoginMode:'qr',account:senderAccounts[0],accounts:senderAccounts,sheets:[]}}}));
  await page.route(/\/api\/simple\/bulk-messaging(?:\/[^?]*)?(?:\?.*)?$/,async route=>{
    const request=route.request(),method=request.method(),path=new URL(request.url()).pathname.slice('/api/simple/bulk-messaging'.length).split('/').filter(Boolean);
    const respond=(data:unknown)=>route.fulfill({json:{data}});
    if(method!=='GET')requests.mutations.push(`${method} ${path.join('/')}`);
    if(!path.length&&method==='GET')return respond({campaigns:saved});
    if(!path.length&&method==='POST'){
      const multipart=request.postDataBuffer()!.toString('utf8'),part=multipart.match(/name="config"\r\n\r\n([\s\S]*?)\r\n--/);
      if(!part)throw new Error('Expected campaign configuration in FormData');
      const config=JSON.parse(part[1]) as Config;requests.created.push(config);requests.multipart.push(multipart);
      const existing=saved.find(item=>item.id===`created-${config.requestId}`);if(existing)return respond(existing);
      const next=campaign();Object.assign(next,{id:`created-${config.requestId}`,name:config.name,accountId:config.accountId,body:config.body,recipientCount:config.recipients.length,recipients:config.recipients.map((recipient,index)=>({id:`created-message-${index}`,phone:recipient.phone,name:recipient.name||null,position:index,status:'PENDING',attempts:0,submittedAt:null,error:null})),counts:{...counts(),PENDING:config.recipients.length}});
      const file=multipart.match(/name="attachment"; filename="([^"]+)"\r\nContent-Type: ([^\r]+)/);if(file)next.attachment={filename:file[1],mimeType:file[2],size:24};
      saved.unshift(next);return respond(next);
    }
    if(path[0]==='messages'&&path[2]==='resolve'&&method==='PUT'){
      const value=request.postDataJSON() as {resolution:'SENT'|'NOT_SENT'};requests.resolved.push({id:path[1],...value});
      const current=saved.find(item=>item.recipients.some(recipient=>recipient.id===path[1]));
      if(current){const recipient=current.recipients.find(recipient=>recipient.id===path[1])!;current.counts[recipient.status]--;recipient.status=value.resolution==='SENT'?'SUBMITTED':current.status==='CANCELLED'?'CANCELLED':'PENDING';current.counts[recipient.status]++;recipient.error=null;if(value.resolution==='SENT')recipient.submittedAt=iso();if(current.status!=='CANCELLED')current.status='PAUSED';current.error=null;return respond(current);}
    }
    const current=saved.find(item=>item.id===path[0]);
    if(current&&path.length===1&&method==='GET'){detailReads++;if(await options.holdDetail?.(route,structuredClone(current),detailReads))return;return respond(current);}
    if(current&&path[1]==='status'&&method==='PUT'){
      const value=request.postDataJSON() as {status:BulkCampaignDetail['status'];consent?:boolean};requests.status.push({id:current.id,...value});
      if(value.status==='PAUSED'&&options.pauseError)return route.fulfill({status:500,json:{error:{message:options.pauseError}}});
      if(value.status==='RUNNING'&&options.failFirstStart&&!failedStart){failedStart=true;return route.fulfill({status:409,json:{error:{message:'The selected account is reconnecting. Retry when it is ready.'}}});}
      current.status=value.status;current.nextSendAt=value.status==='RUNNING'?new Date(Date.now()+90000).toISOString():null;
      if(value.status==='CANCELLED'){current.recipients.forEach(recipient=>{if(recipient.status==='PENDING'){current.counts.PENDING--;current.counts.CANCELLED++;recipient.status='CANCELLED';}});}
      return respond(current);
    }
    if(current&&path[1]==='retry-failed'&&method==='POST'){
      requests.retry.push(current.id);current.recipients.forEach(recipient=>{if(recipient.status==='FAILED'){current.counts.FAILED--;current.counts.PENDING++;recipient.status='PENDING';recipient.error=null;}});current.status='PAUSED';return respond(current);
    }
    if(current&&path.length===1&&method==='DELETE'){
      requests.deleted.push(current.id);await options.beforeDelete?.();
      if(options.deleteError)return route.fulfill({status:500,json:{error:{message:options.deleteError}}});
      if(current.status==='RUNNING'||current.counts.PROCESSING||current.counts.UNCERTAIN)return route.fulfill({status:409,json:{error:{message:'Pause sending and resolve uncertain messages before deleting this campaign.'}}});
      saved.splice(saved.indexOf(current),1);return respond({deleted:true});
    }
    return route.fulfill({status:404,json:{error:{message:'Unexpected bulk messaging test request'}}});
  });
  const login=await page.request.post('/api/auth/login',{data:{phone:'9876543210',pin:'2468'}});expect(login.ok()).toBe(true);
  return {saved,requests};
}
async function begin(page:Page,name='Summer stays'){
  await page.goto('/bulk-messaging');await expect(page.getByRole('heading',{name:'Bulk messaging',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'New campaign',exact:true}).click();const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Campaign name',{exact:true}).fill(name);await dialog.getByRole('combobox',{name:'WhatsApp account for bulk messaging',exact:true}).selectOption(accounts[1].id);
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();return dialog;
}

test('previews account-scoped recipients on mobile and starts only after consent, with an idempotent start retry',async({page})=>{
  await page.setViewportSize({width:390,height:844});const fixture=await workspace(page,{failFirstStart:true});const dialog=await begin(page);
  await dialog.getByLabel('Recipient WhatsApp numbers',{exact:true}).fill('+919876543219\n9876543211\n+91 98765 43211\n9876543212\ninvalid');
  const validation=dialog.getByLabel('Recipient validation');await expect(validation).toContainText('2 valid');await expect(validation).toContainText('1 duplicates removed');await expect(validation).toContainText('1 invalid');await expect(validation).toContainText('1 own numbers excluded');
  await dialog.getByRole('button',{name:'Next: message',exact:true}).click();await dialog.getByLabel('Message to send',{exact:false}).fill('A summer offer 🌿\nReply if you would like dates and prices.');
  await dialog.getByRole('button',{name:'Next: review',exact:true}).click();await expect(dialog.getByRole('group',{name:'Message preview',exact:true})).toContainText('A summer offer 🌿');await expect(dialog).toContainText('Fresh random 1–2 minutes');
  const start=dialog.getByRole('button',{name:'Start sending',exact:true});await expect(start).toBeDisabled();await dialog.getByRole('checkbox',{name:'These contacts agreed to receive these messages.',exact:true}).check();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:'data/bulk-wizard-mobile.png',fullPage:true});await dialog.evaluate(element=>{element.scrollTop=0;});await page.screenshot({path:'data/bulk-wizard-mobile-top.png'});
  await start.click();await expect(dialog.getByRole('alert')).toContainText('reconnecting');await expect(dialog.getByRole('button',{name:'Back',exact:true})).toBeDisabled();
  await start.click();await expect(page.getByRole('dialog')).toContainText('Recipients and results');
  expect(fixture.requests.created).toHaveLength(1);expect(fixture.requests.status).toHaveLength(2);expect(fixture.requests.created[0]).toMatchObject({accountId:accounts[1].id,recipients:[{phone:'+919876543211'},{phone:'+919876543212'}],body:'A summer offer 🌿\nReply if you would like dates and prices.',consent:true});
  expect(fixture.requests.created[0].requestId).toMatch(/^[a-f\d-]{36}$/);await expect(page.getByRole('dialog')).toContainText(/Next recipient in 1:/);
});

test('imports quoted CSV names and saves a file campaign as a draft while the sender is disconnected',async({page})=>{
  const fixture=await workspace(page,{connected:false,workerRunning:false});const dialog=await begin(page,'Resort details');
  await dialog.getByRole('button',{name:'Upload CSV',exact:true}).click();await dialog.getByLabel('Recipient CSV file',{exact:true}).setInputFiles({name:'guests.csv',mimeType:'text/csv',buffer:Buffer.from('name,phone\r\n"Guest, ""One""",9876543211\r\n"Guest\nTwo",9876543212\r\nDuplicate,+919876543211')});
  await expect(dialog.getByLabel('Recipient validation')).toContainText('2 valid');await expect(dialog.getByLabel('Recipient validation')).toContainText('1 duplicates removed');await dialog.getByRole('button',{name:'Next: message',exact:true}).click();
  await dialog.getByLabel('Message to send',{exact:false}).fill('Here are the resort details.');await dialog.getByLabel('Attachment (optional)',{exact:true}).setInputFiles({name:'resort-details.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 fictional test')});
  await expect(dialog).toContainText('resort-details.pdf');await expect(dialog).toContainText('1,024 characters');await dialog.getByRole('button',{name:'Next: review',exact:true}).click();await expect(dialog.getByRole('button',{name:'Start sending',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Save draft',exact:true}).click();await expect(page.getByRole('dialog')).toContainText('Draft');expect(fixture.requests.status).toHaveLength(0);
  expect(fixture.requests.created[0].recipients).toEqual([{phone:'+919876543211',name:'Guest, "One"'},{phone:'+919876543212',name:'Guest\nTwo'}]);expect(fixture.requests.multipart[0]).toContain('filename="resort-details.pdf"');
});

test('blocks empty or oversized lists, malformed CSV and oversized attachments, and checks caption length after adding a file',async({page})=>{
  await workspace(page);const dialog=await begin(page);await dialog.getByLabel('Recipient WhatsApp numbers',{exact:true}).fill('not a number');await dialog.getByRole('button',{name:'Next: message',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Add at least one valid recipient.');
  await dialog.getByLabel('Recipient WhatsApp numbers',{exact:true}).fill(Array.from({length:1001},(_,index)=>`+9198765${String(10000+index)}`).join('\n'));await dialog.getByRole('button',{name:'Next: message',exact:true}).click();await expect(dialog.getByRole('alert').first()).toContainText('1,000');
  await dialog.getByRole('button',{name:'Upload CSV',exact:true}).click();await dialog.getByLabel('Recipient CSV file',{exact:true}).setInputFiles({name:'broken.csv',mimeType:'text/csv',buffer:Buffer.from('name,phone\n"Broken,9876543211')});await expect(dialog.getByLabel('Recipient validation')).toContainText('0 valid');await dialog.getByText('Review invalid rows (1)',{exact:true}).click();await expect(dialog).toContainText('quoted CSV field is not closed');
  await dialog.getByRole('button',{name:'Paste numbers',exact:true}).click();await dialog.getByLabel('Recipient WhatsApp numbers',{exact:true}).fill('9876543211, 9876543212');await expect(dialog.getByLabel('Recipient validation')).toContainText('2 valid');await dialog.getByRole('button',{name:'Next: message',exact:true}).click();
  await dialog.getByLabel('Message to send',{exact:false}).fill('A'.repeat(1100));await dialog.getByLabel('Attachment (optional)',{exact:true}).setInputFiles({name:'too-big.pdf',mimeType:'application/pdf',buffer:Buffer.alloc(5*1024*1024+1)});await expect(dialog.getByRole('alert')).toContainText('up to 5 MB');
  await dialog.getByLabel('Attachment (optional)',{exact:true}).setInputFiles({name:'details.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF test')});await dialog.getByRole('button',{name:'Next: review',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('1,024 characters');await dialog.getByLabel('Message to send',{exact:false}).fill('A shorter caption');await dialog.getByRole('button',{name:'Next: review',exact:true}).click();await expect(dialog.getByRole('group',{name:'Message preview',exact:true})).toContainText('details.pdf');
});

test('pauses, resumes, confirms cancellation and exports escaped results without claiming delivery',async({page})=>{
  const current=campaign('RUNNING',['SUBMITTED','PENDING']);current.recipients[0].name='  =SUM(1,2)\n"Guest"';current.recipients[0].error='\t+unsafe';const fixture=await workspace(page,{campaigns:[current]});
  await page.goto('/bulk-messaging');await page.getByRole('button',{name:'View campaign',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText(/Next recipient in 1:/);await expect(dialog).toContainText('Sent to WhatsApp');await expect(dialog).toContainText('not a delivery or read confirmation');
  await dialog.getByRole('button',{name:'Pause sending',exact:true}).click();await expect(dialog.getByRole('button',{name:'Resume sending',exact:true})).toBeVisible();await dialog.getByRole('button',{name:'Resume sending',exact:true}).click();await expect(dialog.getByRole('button',{name:'Pause sending',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Cancel remaining',exact:true}).click();expect(fixture.requests.status).toHaveLength(2);await dialog.getByRole('button',{name:'Confirm cancel remaining',exact:true}).click();await expect(dialog).toContainText('Cancelled');expect(fixture.requests.status.map(item=>item.status)).toEqual(['PAUSED','RUNNING','CANCELLED']);expect(fixture.requests.status[1].consent).toBe(true);
  const downloadPromise=page.waitForEvent('download');await dialog.getByRole('button',{name:'Export results',exact:true}).click();const download=await downloadPromise;const csv=await readFile((await download.path())!,'utf8');expect(csv).toContain('"\'  =SUM(1,2)\n""Guest"""');expect(csv).toContain('"\'+919876543211"');expect(csv).toContain('"\'\t+unsafe"');
});

test('requires an explicit outcome for uncertain sends before retrying or deleting',async({page})=>{
  const fixture=await workspace(page,{campaigns:[campaign('NEEDS_REVIEW',['UNCERTAIN','FAILED'])]});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'View campaign',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('will not be resent automatically');await expect(dialog.getByRole('button',{name:'Delete campaign',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Retry failed recipients',exact:true})).toHaveCount(0);
  await dialog.getByRole('button',{name:'Delete campaign',exact:true}).click();await expect(dialog.getByRole('group',{name:'Confirm campaign deletion',exact:true})).toContainText('Review the uncertain message outcomes');await expect(dialog.getByRole('button',{name:'Delete campaign permanently',exact:true})).toHaveCount(0);expect(fixture.requests.deleted).toHaveLength(0);await dialog.getByRole('button',{name:'Review uncertain messages',exact:true}).click();await expect(dialog.getByRole('combobox',{name:'Filter campaign recipients by status',exact:true})).toHaveValue('UNCERTAIN');
  await dialog.getByRole('button',{name:'Confirm already sent',exact:true}).click();expect(fixture.requests.resolved).toHaveLength(0);await expect(dialog.getByRole('group',{name:'Confirm uncertain message outcome',exact:true})).toContainText('without sending again');await dialog.getByRole('button',{name:'Mark as already sent',exact:true}).click();expect(fixture.requests.resolved).toEqual([{id:'bulk-message-0',resolution:'SENT'}]);
  await dialog.getByRole('button',{name:'Retry failed recipients',exact:true}).click();expect(fixture.requests.retry).toHaveLength(0);await dialog.getByRole('button',{name:'Confirm retry failed',exact:true}).click();expect(fixture.requests.retry).toEqual(['bulk-saved']);expect(fixture.saved[0].counts.SUBMITTED).toBe(1);expect(fixture.saved[0].counts.PENDING).toBe(1);
  await dialog.getByRole('button',{name:'Delete campaign',exact:true}).click();expect(fixture.requests.deleted).toHaveLength(0);await dialog.getByRole('button',{name:'Delete campaign permanently',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);expect(fixture.requests.deleted).toEqual(['bulk-saved']);
});

test('queues an uncertain recipient only after confirming it was not sent',async({page})=>{
  const fixture=await workspace(page,{campaigns:[campaign('NEEDS_REVIEW',['UNCERTAIN'])]});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'View campaign',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'Confirm not sent and retry',exact:true}).click();expect(fixture.requests.resolved).toHaveLength(0);await dialog.getByRole('button',{name:'Confirm not sent and queue again',exact:true}).click();expect(fixture.requests.resolved).toEqual([{id:'bulk-message-0',resolution:'NOT_SENT'}]);await expect(dialog.locator('.bm-result .bm-status')).toHaveText('Pending');await expect(dialog.getByRole('button',{name:'Resume sending',exact:true})).toBeVisible();
});

test('reviews a cancelled uncertain send without offering to resend it or retry failed recipients',async({page})=>{
  const fixture=await workspace(page,{campaigns:[campaign('CANCELLED',['UNCERTAIN','FAILED'])]});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'View campaign',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('button',{name:'Retry failed recipients',exact:true})).toHaveCount(0);await expect(dialog.getByRole('button',{name:'Delete campaign',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Confirm not sent',exact:true}).click();expect(fixture.requests.resolved).toHaveLength(0);await expect(dialog.getByRole('group',{name:'Confirm uncertain message outcome',exact:true})).toContainText('campaign stays cancelled');await dialog.getByRole('button',{name:'Mark as not sent',exact:true}).click();expect(fixture.requests.resolved).toEqual([{id:'bulk-message-0',resolution:'NOT_SENT'}]);expect(fixture.saved[0].status).toBe('CANCELLED');expect(fixture.saved[0].counts.CANCELLED).toBe(1);expect(fixture.saved[0].counts.PENDING).toBe(0);await expect(dialog.getByRole('button',{name:'Resume sending',exact:true})).toHaveCount(0);await expect(dialog.getByRole('button',{name:'Retry failed recipients',exact:true})).toHaveCount(0);
});

test('keeps a pause response when an older polling response arrives later',async({page})=>{
  let armed=false,release:(()=>Promise<void>)|undefined;
  await workspace(page,{campaigns:[campaign('RUNNING')],holdDetail:async(route,detail)=>{
    if(!armed||release)return false;release=async()=>{try{await route.fulfill({json:{data:detail}});}catch{/* The stale fetch has been aborted by the command. */}};return true;
  }});
  await page.goto('/bulk-messaging');await page.getByRole('button',{name:'View campaign',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('button',{name:'Pause sending',exact:true})).toBeVisible();
  armed=true;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await expect.poll(()=>!!release).toBe(true);
  await dialog.getByRole('button',{name:'Pause sending',exact:true}).click();await expect(dialog.getByRole('button',{name:'Resume sending',exact:true})).toBeVisible();await release!();await expect(dialog.getByRole('button',{name:'Resume sending',exact:true})).toBeVisible();await expect(dialog.locator('.bm-detail-heading .bm-status')).toHaveText('Paused');
});

test('exposes deletion on a running campaign card and pauses before confirmed deletion',async({page})=>{
  await page.setViewportSize({width:390,height:844});const fixture=await workspace(page,{campaigns:[campaign('RUNNING')]});await page.goto('/bulk-messaging');
  await page.getByRole('button',{name:'Delete campaign: Weekend offer',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('group',{name:'Confirm campaign deletion',exact:true})).toContainText('Sending will be paused first');expect(fixture.requests.mutations).toHaveLength(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await dialog.getByRole('button',{name:'Pause and delete campaign',exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:'data/bulk-delete-mobile.png'});
  await dialog.getByRole('button',{name:'Pause and delete campaign',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);expect(fixture.requests.mutations).toEqual(['PUT bulk-saved/status','DELETE bulk-saved']);await expect(page.getByRole('button',{name:'Delete campaign: Weekend offer',exact:true})).toHaveCount(0);
});

test('keeps deletion available and reviewable when pausing the running campaign fails',async({page})=>{
  const fixture=await workspace(page,{campaigns:[campaign('RUNNING')],pauseError:'Operation failed. Please check the server configuration.'});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'Delete campaign: Weekend offer',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'Pause and delete campaign',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('server configuration');expect(fixture.requests.status).toEqual([{id:'bulk-saved',status:'PAUSED'}]);expect(fixture.requests.deleted).toHaveLength(0);await expect(dialog.getByRole('button',{name:'Pause and delete campaign',exact:true})).toBeEnabled();await expect(dialog.getByRole('button',{name:'Delete campaign',exact:true})).toBeVisible();
  const refreshed=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/simple/bulk-messaging/bulk-saved'&&response.request().method()==='GET');await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await refreshed;await expect(dialog.getByRole('alert')).toContainText('server configuration');expect(fixture.requests.deleted).toHaveLength(0);
});

test('pauses an in-flight campaign and waits for its message result before allowing deletion',async({page})=>{
  const current=campaign('RUNNING',['PROCESSING','PENDING']),fixture=await workspace(page,{campaigns:[current]});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'Delete campaign: Weekend offer',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'Pause and delete campaign',exact:true}).click();
  await expect(dialog.getByRole('group',{name:'Confirm campaign deletion',exact:true})).toContainText('Wait for the current message to finish');await expect(dialog.getByRole('button',{name:'Delete campaign permanently',exact:true})).toBeDisabled();expect(fixture.requests.deleted).toHaveLength(0);
  current.counts.PROCESSING=0;current.counts.SUBMITTED=1;current.recipients[0].status='SUBMITTED';current.recipients[0].submittedAt=iso();await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await expect(dialog.getByRole('button',{name:'Delete campaign permanently',exact:true})).toBeEnabled();expect(fixture.requests.deleted).toHaveLength(0);
  await dialog.getByRole('button',{name:'Delete campaign permanently',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);expect(fixture.requests.deleted).toEqual(['bulk-saved']);
});

test('keeps failed deletion reviewable and blocks repeated actions or dismissal while deleting',async({page})=>{
  let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});const fixture=await workspace(page,{campaigns:[campaign('PAUSED')],deleteError:'The campaign could not be deleted. Try again.',beforeDelete:()=>pending});await page.goto('/bulk-messaging');await page.getByRole('button',{name:'Delete campaign: Weekend offer',exact:true}).click();const dialog=page.getByRole('dialog'),remove=dialog.getByRole('button',{name:'Delete campaign permanently',exact:true});await remove.click();await expect(remove).toBeDisabled();await expect.poll(()=>fixture.requests.deleted.length).toBe(1);await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await expect(dialog).toBeVisible();expect(fixture.requests.deleted).toHaveLength(1);
  release();await expect(dialog.getByRole('alert')).toContainText('could not be deleted');await expect(remove).toBeEnabled();await expect(dialog.getByRole('group',{name:'Confirm campaign deletion',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Keep campaign',exact:true})).toBeEnabled();
});
