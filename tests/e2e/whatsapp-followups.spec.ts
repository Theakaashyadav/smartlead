import {test,expect,type Page} from '@playwright/test';
import type {FollowupConfig,FollowupConversation,FollowupConversationDetail,FollowupRule,FollowupState,WhatsAppAdContextDTO} from '../../src/lib/whatsapp-followup-shared';

const accounts=[
  {id:'followup-sales',name:'Sales WhatsApp',phone:'+919876543210',status:'CONNECTED',qrCode:null,lastError:null},
  {id:'followup-branch',name:'Branch WhatsApp',phone:'+919876543219',status:'CONNECTED',qrCode:null,lastError:null},
];
const contacts={
  [accounts[0].id]:[{name:'Sales team',phone:'120363111111111111@g.us',kind:'group'},{name:'Sales executive',phone:'+919876543211'},{name:'Sales owner',phone:'+919876543212'}],
  [accounts[1].id]:[{name:'Branch team',phone:'120363222222222222@g.us',kind:'group'},{name:'Branch executive',phone:'+919876543213'},{name:'Branch owner',phone:'+919876543214'}],
};
const iso=()=>new Date().toISOString();
const config=(accountId=accounts[0].id):FollowupConfig=>({accountId,name:'Property ad follow-up',fallbackProject:'Noida Studios',triggerMessage:'Thank you for your Noida Studios enquiry! Please share your requirements.',greeting:'Hello {name}, thank you for asking about {project}.',completionMessage:'Thank you. Our team will contact you.',questions:[{id:'budget',text:'What is your budget?'},{id:'location',text:'Which location do you prefer?'}],sendTiming:'AFTER_ANSWERS',recipients:[{...contacts[accountId][0],leadCount:1}],executiveNotificationPhone:contacts[accountId][1].phone,notificationPhone:contacts[accountId][2].phone,adMappings:[],reminderAfterMinutes:30,maxReminders:0,testMode:false});
const rule=(enabled=false):FollowupRule=>({...config(),id:'saved-flow',enabled,activatedAt:enabled?iso():null,createdAt:iso(),updatedAt:iso(),conversationCount:0});

function conversation(id:string,name:string,status:FollowupConversation['status']):FollowupConversationDetail{
  return {id,ruleId:'saved-flow',ruleName:'Property ad follow-up',accountId:accounts[0].id,name,phone:'+919876543215',project:'Noida Studios',status,forwardStatus:'NOT_READY',questionIndex:status==='WAITING_ANSWER'?1:0,questions:config().questions,answers:status==='WAITING_ANSWER'?[{questionId:'budget',question:'What is your budget?',answer:'Around 50 lakh',answeredAt:iso()}]:[],recipient:null,startedAt:iso(),lastInboundAt:iso(),lastOutboundAt:iso(),ad:{id:'studio-ad',title:'Noida Studio Launch',sourceUrl:'https://www.instagram.com/p/studio-ad/'},error:status==='NEEDS_REVIEW'?'WhatsApp acceptance is uncertain. Check the linked account before continuing.':null,messages:status==='NEEDS_REVIEW'?[{id:'uncertain-question',direction:'OUT',kind:'QUESTION',body:'What is your budget?',status:'UNCERTAIN',recipient:'+919876543215',createdAt:iso(),error:'Acceptance is uncertain.'}]:[{id:`${id}-inquiry`,direction:'IN',kind:'REPLY',body:'Please share more details about the studios.',status:'RECEIVED',recipient:'+919876543215',createdAt:iso(),error:null}]};
}

async function workspace(page:Page,options:{rules?:FollowupRule[];leads?:FollowupConversationDetail[];contexts?:WhatsAppAdContextDTO[];accounts?:typeof accounts;deleteError?:string;beforeDelete?:()=>Promise<void>}={}){
  const rules=options.rules||[],leads=options.leads||[],contexts=options.contexts||[];
  const requests={created:[] as FollowupConfig[],updated:[] as FollowupConfig[],deletedRules:[] as string[],deletedLeads:[] as string[],enabled:[] as {id:string;enabled:boolean}[],testMode:[] as {id:string;testMode:boolean}[],paused:[] as {id:string;paused:boolean}[],resolved:[] as {id:string;resolution:'SENT'|'NOT_SENT'}[],contacts:[] as string[],refresh:[] as string[],adLists:[] as {accountId:string;page:number}[],adDetails:[] as string[],mutations:[] as string[]};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'followup-ui',name:'Follow-up workspace'},workerRunning:true,workerMessage:null,whatsappLoginMode:'qr',account:(options.accounts||accounts)[0],accounts:options.accounts||accounts,sheets:[]};
  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:state}}));
  await page.route(/\/api\/simple\/contacts(?:\?.*)?$/,route=>{
    const accountId=new URL(route.request().url()).searchParams.get('accountId')||'';requests.contacts.push(accountId);
    return route.fulfill({json:{data:{contacts:contacts[accountId]||[],updatedAt:iso()}}});
  });
  await page.route('**/api/simple/contacts/refresh',route=>{requests.refresh.push(route.request().postDataJSON()?.accountId||'');return route.fulfill({json:{data:{refreshing:true}}});});
  await page.route(/\/api\/simple\/whatsapp-followups(?:\/[^?]*)?(?:\?.*)?$/,async route=>{
    const url=new URL(route.request().url()),method=route.request().method();
    const path=url.pathname.slice('/api/simple/whatsapp-followups'.length).split('/').filter(Boolean);
    const respond=(data:unknown)=>route.fulfill({json:{data}});
    if(method!=='GET')requests.mutations.push(`${method} ${path.join('/')}`);
    if(path[0]==='ad-contexts'&&method==='GET'){
      if(path.length===1){
        const accountId=url.searchParams.get('accountId')||'',page=Number(url.searchParams.get('page')||1);requests.adLists.push({accountId,page});
        const filtered=contexts.filter(context=>!accountId||context.accountId===accountId);
        return respond({contexts:filtered.slice((page-1)*25,page*25).map(context=>({...context,ad:{...context.ad,thumbnail:undefined}})),total:filtered.length,page,pageSize:25});
      }
      requests.adDetails.push(path[1]);const context=contexts.find(context=>context.id===path[1]);if(context)return respond(context);
      return route.fulfill({status:404,json:{error:{message:'Ad enquiry not found'}}});
    }
    if(!path.length&&method==='GET'){
      const filtered=leads.filter(lead=>(!url.searchParams.get('ruleId')||lead.ruleId===url.searchParams.get('ruleId'))&&(!url.searchParams.get('status')||lead.status===url.searchParams.get('status')));
      return respond({rules,conversations:filtered,total:filtered.length,page:1,pageSize:25,summary:{total:leads.length,waiting:leads.filter(lead=>['ASKING','WAITING_ANSWER'].includes(lead.status)).length,completed:leads.filter(lead=>lead.status==='COMPLETED').length,needsReview:leads.filter(lead=>lead.status==='NEEDS_REVIEW').length}} satisfies FollowupState);
    }
    if(!path.length&&method==='POST'){
      const value=route.request().postDataJSON() as FollowupConfig;requests.created.push(value);
      const created={...value,id:'new-flow',enabled:false,activatedAt:null,createdAt:iso(),updatedAt:iso(),conversationCount:0};rules.push(created);return respond(created);
    }
    if(path.length===1&&method==='PUT'){
      const value=route.request().postDataJSON() as FollowupConfig;requests.updated.push(value);
      const current=rules.find(rule=>rule.id===path[0]);if(current){Object.assign(current,value,{updatedAt:iso()});return respond(current);}
    }
    if(path.length===1&&method==='DELETE'){
      requests.deletedRules.push(path[0]);await options.beforeDelete?.();
      if(options.deleteError)return route.fulfill({status:409,json:{error:{message:options.deleteError}}});
      const index=rules.findIndex(rule=>rule.id===path[0]);if(index<0)return route.fulfill({status:404,json:{error:{message:'Follow-up not found'}}});
      rules.splice(index,1);for(let lead=leads.length-1;lead>=0;lead--)if(leads[lead].ruleId===path[0])leads.splice(lead,1);
      return respond({deleted:true});
    }
    if(path.length===2&&path[1]==='enabled'&&method==='PUT'){
      const value=route.request().postDataJSON() as {enabled:boolean};requests.enabled.push({id:path[0],...value});
      const current=rules.find(rule=>rule.id===path[0]);if(current){Object.assign(current,value);return respond(current);}
    }
    if(path.length===2&&path[1]==='test-mode'&&method==='PUT'){
      const value=route.request().postDataJSON() as {testMode:boolean};requests.testMode.push({id:path[0],...value});
      const current=rules.find(rule=>rule.id===path[0]);if(current){Object.assign(current,value,{updatedAt:iso()});return respond(current);}
    }
    if(path[0]==='conversations'){
      const lead=leads.find(lead=>lead.id===path[1]);
      if(lead&&path.length===2&&method==='GET')return respond(lead);
      if(lead&&path.length===2&&method==='DELETE'){
        requests.deletedLeads.push(lead.id);await options.beforeDelete?.();
        if(options.deleteError)return route.fulfill({status:409,json:{error:{message:options.deleteError}}});
        leads.splice(leads.indexOf(lead),1);const current=rules.find(rule=>rule.id===lead.ruleId);if(current)current.conversationCount=Math.max(0,current.conversationCount-1);
        return respond({deleted:true});
      }
      if(lead&&path[2]==='paused'&&method==='PUT'){
        const value=route.request().postDataJSON() as {paused:boolean};requests.paused.push({id:lead.id,...value});
        lead.status=value.paused?'PAUSED':'WAITING_ANSWER';return respond(lead);
      }
    }
    if(path[0]==='messages'&&path[2]==='resolve'&&method==='PUT'){
      const value=route.request().postDataJSON() as {resolution:'SENT'|'NOT_SENT'};requests.resolved.push({id:path[1],...value});
      const lead=leads.find(lead=>lead.messages.some(message=>message.id===path[1]));
      if(lead){const message=lead.messages.find(message=>message.id===path[1])!;message.status=value.resolution==='SENT'?'SUBMITTED':'QUEUED';message.manuallyConfirmed=value.resolution==='SENT';message.error=null;lead.status=value.resolution==='SENT'?'WAITING_ANSWER':'ASKING';lead.error=null;return respond({resolved:true});}
    }
    return route.fulfill({status:404,json:{error:{message:'Unexpected follow-up test request'}}});
  });
  const login=await page.request.post('/api/auth/login',{data:{phone:'9876543210',pin:'2468'}});expect(login.ok()).toBe(true);
  return {rules,leads,contexts,requests};
}

test('creates an ad-only flow with ordered questions, account-scoped recipients, and explicit activation',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page);await page.goto('/dashboard');
  await page.getByRole('link',{name:'Follow-ups',exact:true}).click();await expect(page).toHaveURL(/\/whatsapp-followups$/);
  await expect(page.getByRole('heading',{name:'WhatsApp lead follow-ups',exact:true})).toBeVisible();
  await expect(page.getByText('unmatched leads receive no follow-up.',{exact:false})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.getByRole('button',{name:'Create follow-up',exact:true}).first().click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('New flows are saved paused.');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Branch property enquiries');
  await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[1].id);
  await dialog.getByLabel('Fallback project name').fill('Branch Residences');
  await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill('Thank you for your Branch Residences enquiry! Please share your requirements.');
  await expect(dialog.getByRole('heading',{name:'Match ads to project names',exact:true})).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Add ad mapping',exact:true})).toHaveCount(0);
  await expect(dialog.getByRole('radio',{name:/After all questions are answered/})).toBeChecked();
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await dialog.getByLabel('Greeting message').fill('Welcome {name}! Thank you for asking about {project}.');
  await dialog.getByRole('textbox',{name:'Question 1',exact:true}).fill('Which location do you prefer?');
  await dialog.getByRole('button',{name:'Add question',exact:true}).click();await dialog.getByRole('textbox',{name:'Question 2',exact:true}).fill('What is your budget?');
  await dialog.getByRole('button',{name:'Move question 2 up',exact:true}).click();
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveValue('What is your budget?');
  await dialog.getByRole('checkbox',{name:'Remind the lead if they stop answering',exact:true}).check();
  await dialog.getByLabel('Reminder delay in minutes',{exact:true}).fill('30');await dialog.getByRole('combobox',{name:'Maximum reminders',exact:true}).selectOption('2');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();
  await expect(dialog.getByRole('checkbox',{name:/Sales team/})).toHaveCount(0);
  await dialog.getByRole('checkbox',{name:/Branch team/}).check();await dialog.getByRole('spinbutton',{name:'Leads per turn for Branch team',exact:true}).fill('2');
  await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  const executive=dialog.getByRole('group',{name:'Executive follow-up notification recipient',exact:true});
  const owner=dialog.getByRole('group',{name:'Your follow-up notification recipient',exact:true});
  await expect(executive.getByRole('radio',{name:/Branch team/})).toHaveCount(0);
  await executive.getByRole('radio',{name:/Branch executive/}).check();await owner.getByRole('radio',{name:/Branch owner/}).check();
  await expect(dialog.locator('.wf-preview pre')).toContainText('What is your budget?');await expect(dialog.locator('.wf-preview pre')).toContainText('Which location do you prefer?');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('followup-editor-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.created).toHaveLength(1);expect(f.requests.created[0]).toMatchObject({accountId:accounts[1].id,name:'Branch property enquiries',fallbackProject:'Branch Residences',triggerMessage:'Thank you for your Branch Residences enquiry! Please share your requirements.',sendTiming:'AFTER_ANSWERS',questions:[{text:'What is your budget?'},{text:'Which location do you prefer?'}],recipients:[{name:'Branch team',phone:contacts[accounts[1].id][0].phone,leadCount:2}],executiveNotificationPhone:contacts[accounts[1].id][1].phone,notificationPhone:contacts[accounts[1].id][2].phone,adMappings:[],maxReminders:2,reminderAfterMinutes:30});
  expect(new Set(f.requests.created[0].questions.map(question=>question.id)).size).toBe(2);expect(f.requests.created[0].testMode).toBe(false);
  expect(f.requests.created[0]).not.toHaveProperty('enabled');expect(f.requests.enabled).toEqual([]);
  await expect(page.getByRole('status')).toContainText('saved paused');
  await page.getByRole('button',{name:'Activate follow-up',exact:true}).click();
  await expect(page.getByRole('article').getByText('Active',{exact:true})).toBeVisible();expect(f.requests.enabled).toEqual([{id:'new-flow',enabled:true}]);
  await page.screenshot({path:test.info().outputPath('followup-section-mobile.png'),fullPage:true});
  expect(f.requests.contacts.length).toBeGreaterThan(0);expect(f.requests.contacts.every(id=>id===accounts[1].id)).toBe(true);expect(f.requests.refresh.every(id=>id===accounts[1].id)).toBe(true);
});

test('immediate sharing previews only identity fields and edits do not activate a paused flow',async({page})=>{
  const saved={...rule(),adMappings:[{match:'legacy-ad',project:'Saved legacy project'}]};
  const f=await workspace(page,{rules:[saved]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true})).toBeDisabled();
  await expect(dialog.getByLabel('Ad automatic message to match',{exact:true})).toHaveValue(config().triggerMessage!);
  await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await expect(dialog.getByRole('button',{name:'Next: questions',exact:true})).toHaveCount(0);
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog.locator('.wf-preview pre')).toContainText('Name: WhatsApp contact name');
  await expect(dialog.locator('.wf-preview pre')).not.toContainText('What is your budget?');await expect(dialog.locator('.wf-preview pre')).not.toContainText('Which location do you prefer?');
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated).toHaveLength(1);expect(f.requests.updated[0]).toMatchObject({accountId:accounts[0].id,sendTiming:'IMMEDIATE',questions:[],greeting:'',completionMessage:'',maxReminders:0,reminderAfterMinutes:30,adMappings:saved.adMappings});expect(f.requests.enabled).toEqual([]);
  await expect(page.getByRole('button',{name:'Activate follow-up',exact:true})).toBeVisible();
});

test('creates immediate sharing without configuring questions or reminders',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page);await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Create follow-up',exact:true}).first().click();const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Immediate resort leads');
  await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[0].id);
  await dialog.getByLabel('Fallback project name').fill('Shubhkadam Resorts');
  await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill('Thank you for your resort enquiry!');
  await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await expect(dialog.getByLabel('Follow-up setup steps')).not.toContainText('Questions');
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveCount(0);
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();
  await expect(dialog.getByRole('checkbox',{name:'Remind the lead if they stop answering',exact:true})).toHaveCount(0);
  await dialog.getByRole('checkbox',{name:/Sales team/}).check();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog.locator('.wf-review')).toContainText('Not needed');await expect(dialog.locator('.wf-review')).toContainText('Off');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('immediate-sharing-review-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.created[0]).toMatchObject({sendTiming:'IMMEDIATE',questions:[],greeting:'',completionMessage:'',maxReminders:0,reminderAfterMinutes:30});
  await expect(page.getByRole('article')).toContainText('Not needed');expect(f.requests.enabled).toEqual([]);
});

test('switching an immediate flow to after answers requires questions and retains unsaved drafts across toggles',async({page})=>{
  const saved={...rule(),sendTiming:'IMMEDIATE' as const,questions:[],greeting:'',completionMessage:'',maxReminders:0 as const};
  const f=await workspace(page,{rules:[saved]});await page.goto('/whatsapp-followups');await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await dialog.getByRole('radio',{name:/After all questions are answered/}).check();await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await expect(dialog.getByLabel('Greeting message')).not.toHaveValue('');await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveAttribute('required','');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toBeVisible();
  await dialog.getByRole('textbox',{name:'Question 1',exact:true}).fill('What dates would you like?');
  await dialog.getByRole('checkbox',{name:'Remind the lead if they stop answering',exact:true}).check();await dialog.getByLabel('Reminder delay in minutes',{exact:true}).fill('2');
  await dialog.getByRole('button',{name:'Back',exact:true}).click();await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Back',exact:true}).click();
  await dialog.getByRole('radio',{name:/After all questions are answered/}).check();await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveValue('What dates would you like?');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Back',exact:true}).click();await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated[0]).toMatchObject({sendTiming:'IMMEDIATE',questions:[],maxReminders:0,reminderAfterMinutes:30});
});

test('shows immediate lead history without empty question progress',async({page})=>{
  const lead={...conversation('immediate-lead','Immediate Guest','COMPLETED'),questions:[],answers:[],questionIndex:0};
  await workspace(page,{rules:[{...rule(true),sendTiming:'IMMEDIATE',questions:[],greeting:''}],leads:[lead]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:/Incoming leads/}).click();await expect(page.getByRole('article')).toContainText('No questions needed');await expect(page.getByRole('article')).not.toContainText('0 / 0');
  await page.getByRole('button',{name:'View lead',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('This lead uses immediate sharing; no questions are asked.');await expect(dialog.getByRole('heading',{name:'Questions and answers',exact:true})).toHaveCount(0);
});

test('creates another ad follow-up on an existing account and requires its automatic message',async({page})=>{
  const f=await workspace(page,{rules:[rule(),{...rule(),id:'branch-flow',accountId:accounts[1].id}]});await page.goto('/whatsapp-followups');
  await expect(page.getByRole('button',{name:'Create follow-up',exact:true})).toBeEnabled();
  await expect(page.getByRole('article').first()).toContainText(config().triggerMessage!);
  await page.getByRole('button',{name:'Create follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Resort stay enquiries');
  await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[0].id);
  await dialog.getByLabel('Fallback project name').fill('Shubhkadam Resorts');
  await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill('   ');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('Paste the unique automatic message');
  const trigger='Thank you for your Stay booking At resort enquiry with Shubhkadam Resorts! 🌿 Please share your travel dates and number of guests.';
  await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill(trigger);
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await dialog.getByRole('textbox',{name:'Question 1',exact:true}).fill('What dates would you like to visit?');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();
  await dialog.getByRole('checkbox',{name:/Sales team/}).check();
  await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog.locator('.wf-trigger')).toContainText(trigger);
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.created[0]).toMatchObject({accountId:accounts[0].id,triggerMessage:trigger});
  expect(f.rules.filter(flow=>flow.accountId===accounts[0].id)).toHaveLength(2);
  expect(f.requests.enabled).toEqual([]);
});

test('validates, reorders, and saves single-answer poll options while keeping text questions compatible',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page,{rules:[rule()]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();let dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await expect(dialog.getByRole('combobox',{name:'Answer type for question 1',exact:true})).toHaveValue('TEXT');
  await dialog.getByRole('combobox',{name:'Answer type for question 1',exact:true}).selectOption('CHOICE');
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveAttribute('maxlength','255');
  await expect(dialog.getByRole('textbox',{name:'Option 1 for question 1',exact:true})).toHaveAttribute('maxlength','100');
  await expect(dialog.getByRole('button',{name:'Remove option 1 for question 1',exact:true})).toBeDisabled();
  await expect(dialog).toContainText('Sent as a single-answer WhatsApp poll.');
  await dialog.getByRole('textbox',{name:'Option 1 for question 1',exact:true}).fill(' Under 50 lakh ');
  await dialog.getByRole('textbox',{name:'Option 2 for question 1',exact:true}).fill('under 50 LAKH');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Each option for question 1 must be different.');
  await dialog.getByRole('textbox',{name:'Option 2 for question 1',exact:true}).fill('STOP!');
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Replace the stop or opt-out wording');
  await dialog.getByRole('textbox',{name:'Option 2 for question 1',exact:true}).fill('50 lakh to 1 crore');
  await dialog.getByRole('button',{name:'Add option to question 1',exact:true}).click();await dialog.getByRole('textbox',{name:'Option 3 for question 1',exact:true}).fill(' Above 1 crore ');
  await dialog.getByRole('button',{name:'Move option 3 up for question 1',exact:true}).click();
  await dialog.getByRole('button',{name:'Move question 1 down',exact:true}).click();
  await expect(dialog.getByRole('combobox',{name:'Answer type for question 1',exact:true})).toHaveValue('TEXT');
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveAttribute('maxlength','500');
  await expect(dialog.getByRole('textbox',{name:'Option 2 for question 2',exact:true})).toHaveValue(' Above 1 crore ');
  const preview=dialog.getByRole('group',{name:'Question 2 preview',exact:true});
  await expect(preview.getByRole('listitem')).toHaveText(['Under 50 lakh','Above 1 crore','50 lakh to 1 crore']);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await dialog.getByRole('group',{name:'Answer options for question 2',exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:test.info().outputPath('followup-poll-options-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog).toContainText('1 multiple choice');await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated[0].questions).toEqual([{id:'location',text:'Which location do you prefer?'},{id:'budget',text:'What is your budget?',options:['Under 50 lakh','Above 1 crore','50 lakh to 1 crore']}]);
  expect(f.requests.enabled).toEqual([]);await page.reload();await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await expect(dialog.getByRole('combobox',{name:'Answer type for question 2',exact:true})).toHaveValue('CHOICE');
  await expect(dialog.getByRole('textbox',{name:'Option 2 for question 2',exact:true})).toHaveValue('Above 1 crore');
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  const lead=conversation('poll-lead','Poll Test','COMPLETED');lead.questions=f.rules[0].questions;lead.answers=[{questionId:'budget',question:'What is your budget?',answer:'Above 1 crore',answeredAt:iso()}];f.leads.push(lead);
  await page.reload();await page.getByRole('button',{name:/Incoming leads/}).click();await page.getByRole('button',{name:'View lead',exact:true}).click();dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('group',{name:'Options offered for question 2',exact:true}).getByRole('listitem')).toHaveText(['Under 50 lakh','Above 1 crore','50 lakh to 1 crore']);
  await expect(dialog.locator('.wf-answer.answered > p')).toHaveText('Above 1 crore');
});

test('persists Test mode independently of activation and preserves it when editing a flow',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page,{rules:[rule()]});await page.goto('/whatsapp-followups');
  const card=page.getByRole('article'),toggle=card.getByRole('switch',{name:'Test mode',exact:true});
  await expect(toggle).toHaveAttribute('aria-checked','false');await expect(card.getByText('OFF',{exact:true})).toBeVisible();
  await toggle.click();await expect(toggle).toHaveAttribute('aria-checked','true');await expect(toggle).toBeEnabled();
  expect(f.requests.testMode).toEqual([{id:'saved-flow',testMode:true}]);expect(f.requests.enabled).toEqual([]);
  await expect(card.getByText('ON',{exact:true})).toBeVisible();await expect(card.getByText('Paused',{exact:true})).toBeVisible();
  await expect(card).toContainText('On starts real greetings, questions, and lead sharing for any new incoming direct message.');
  await expect(card).toContainText('This flow is paused. Activate it before testing');await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();await expect(toggle).toHaveAttribute('aria-checked','true');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('followup-test-mode-mobile.png'),fullPage:true});
  await card.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Test mode is on: any new incoming direct message can start this flow.');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog).toContainText('On · any new direct message');
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated[0]).not.toHaveProperty('testMode');expect(f.rules[0].testMode).toBe(true);expect(f.requests.enabled).toEqual([]);
  await card.getByRole('button',{name:'Activate follow-up',exact:true}).click();await expect(card.getByText('Active',{exact:true})).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Follow-up activated in Test mode.');
  expect(f.requests.enabled).toEqual([{id:'saved-flow',enabled:true}]);
  await toggle.click();await expect(toggle).toHaveAttribute('aria-checked','false');await expect(toggle).toBeEnabled();
  await expect(card).toContainText('Off starts only new leads with a matching ad automatic message.');await expect(card.getByText('Active',{exact:true})).toBeVisible();
  expect(f.requests.testMode).toEqual([{id:'saved-flow',testMode:true},{id:'saved-flow',testMode:false}]);expect(f.requests.enabled).toEqual([{id:'saved-flow',enabled:true}]);
  await page.reload();await expect(toggle).toHaveAttribute('aria-checked','false');await expect(card.getByText('Active',{exact:true})).toBeVisible();
});

test('an open editor cannot restore Test mode after another tab turns it off',async({page})=>{
  const f=await workspace(page,{rules:[{...rule(),testMode:true}]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Test mode is on:');
  const other=await page.context().newPage(),otherWorkspace=await workspace(other,{rules:f.rules});await other.goto('/whatsapp-followups');
  await other.getByRole('switch',{name:'Test mode',exact:true}).click();await expect(other.getByRole('switch',{name:'Test mode',exact:true})).toHaveAttribute('aria-checked','false');
  expect(otherWorkspace.requests.testMode).toEqual([{id:'saved-flow',testMode:false}]);
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Updated property flow');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated[0]).not.toHaveProperty('testMode');expect(f.rules[0].testMode).toBe(false);
  await expect(page.getByRole('switch',{name:'Test mode',exact:true})).toHaveAttribute('aria-checked','false');expect(f.requests.enabled).toEqual([]);
  await other.close();
});

test('shows captured ad creative and purpose with account filters while follow-ups stay paused',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const thumbnail=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=600;canvas.height=260;const ctx=canvas.getContext('2d')!;
    ctx.fillStyle='#155743';ctx.fillRect(0,0,600,260);ctx.fillStyle='#fff';ctx.font='bold 34px sans-serif';ctx.fillText('RIVERSIDE HOMES',35,70);ctx.font='26px sans-serif';ctx.fillText('3 BHK apartments in Noida',35,125);ctx.fillStyle='#d5efbc';ctx.fillText('Book a site visit',35,200);return canvas.toDataURL('image/png');
  });
  const captured:WhatsAppAdContextDTO={id:'creative-0777',accountId:accounts[0].id,phone:'+919876540777',name:'Yash Creative Test',ad:{id:'instagram-0777',thumbnail,creativeText:'RIVERSIDE HOMES\n3 BHK apartments in Noida\nBook a site visit',purpose:'Riverside Homes · 3 BHK apartments in Noida',purposeSource:'IMAGE_TEXT',sourceApp:'Instagram',mediaType:'IMAGE',sourceUrl:'https://www.instagram.com/p/creative-0777/',previewUrl:'https://www.facebook.com/ads/creative-0777',imageUrl:'https://images.example.test/creative-0777.png'},purpose:'Riverside Homes · 3 BHK apartments in Noida',status:'DONE',sourceKind:'LIVE_MESSAGE',sourceTimestamp:iso(),receivedAt:iso(),processedAt:iso(),expiresAt:new Date(Date.now()+86_400_000).toISOString(),error:null};
  const missing:WhatsAppAdContextDTO={...captured,id:'creative-no-purpose',accountId:accounts[1].id,phone:'+919876540778',name:'Branch Creative Test',ad:{thumbnail:'data:image/svg+xml;base64,PHN2Zy8+',sourceUrl:'javascript:alert(1)',previewUrl:'https://user:secret@example.test/private-ad',imageUrl:'data:text/html,unsafe'},purpose:null,status:'UNAVAILABLE',sourceKind:'CHAT_HISTORY',processedAt:null,error:'The ad reference did not include a readable image or ad description.'};
  const lead=conversation('creative-lead','Yash Creative Test','PAUSED');lead.ad=captured.ad;lead.purpose=captured.purpose;
  const f=await workspace(page,{rules:[rule()],leads:[lead],contexts:[captured,missing]});const externalImageRequests:string[]=[];
  page.on('request',request=>{if(request.url().includes('images.example.test'))externalImageRequests.push(request.url());});
  await page.goto('/whatsapp-followups');await expect(page.getByRole('switch',{name:'Test mode',exact:true})).toHaveAttribute('aria-checked','false');
  await page.getByRole('button',{name:'Ad enquiries',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Captured ad enquiries',exact:true})).toBeVisible();await expect(page.getByText('Captures are visible even when follow-ups and Test mode are off.',{exact:false})).toBeVisible();
  const salesCard=page.getByRole('article').filter({hasText:'Yash Creative Test'});await expect(salesCard).toContainText('Text extraction complete');await expect(salesCard).toContainText(captured.purpose!);await expect(salesCard).toContainText('From: Text read from creative');
  await expect(page.locator('.wf-ad-enquiries img')).toHaveCount(0);expect(f.requests.adLists[0]).toEqual({accountId:'',page:1});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:test.info().outputPath('followup-ad-enquiries-mobile.png'),fullPage:true});
  await salesCard.getByRole('button',{name:'View creative',exact:true}).click();let dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('img',{name:'Captured ad creative',exact:true})).toHaveAttribute('src',thumbnail);await expect(dialog.locator('.wf-purpose')).toContainText(captured.purpose!);await expect(dialog.locator('.wf-purpose')).toContainText('Identified from: Text read from creative');await expect(dialog.locator('.wf-purpose blockquote')).toContainText('3 BHK apartments in Noida');
  await expect(dialog.getByRole('link',{name:'View original ad',exact:true})).toHaveAttribute('href',captured.ad.sourceUrl!);await expect(dialog.getByRole('link',{name:'Open creative image',exact:true})).toHaveAttribute('href',captured.ad.imageUrl!);
  await dialog.locator('.wf-creative').scrollIntoViewIfNeeded();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:test.info().outputPath('followup-ad-creative-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('combobox',{name:'Filter ad enquiries by WhatsApp account',exact:true}).selectOption(accounts[1].id);await expect(page.getByRole('article')).toHaveCount(1);await expect(page.getByRole('article')).toContainText('Branch Creative Test');await expect(page.getByRole('article')).toContainText('Purpose not identified');
  expect(f.requests.adLists).toContainEqual({accountId:accounts[1].id,page:1});await page.getByRole('button',{name:'View creative',exact:true}).click();dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Purpose not identified');await expect(dialog).toContainText('Text extraction unavailable');await expect(dialog).not.toContainText('Noida Studios');await expect(dialog.locator('img')).toHaveCount(0);await expect(dialog.getByRole('link')).toHaveCount(0);
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await page.getByRole('button',{name:/Incoming leads/}).click();await page.getByRole('button',{name:'View lead',exact:true}).click();dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('region',{name:'Original ad',exact:true})).toContainText(captured.purpose!);await expect(dialog.getByRole('img',{name:'Captured ad creative',exact:true})).toHaveAttribute('src',thumbnail);await expect(dialog).toContainText('Questions and answers');
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await page.getByRole('button',{name:/Follow-up flows/}).click();await expect(page.getByRole('article').getByText('Paused',{exact:true})).toBeVisible();await expect(page.getByRole('switch',{name:'Test mode',exact:true})).toHaveAttribute('aria-checked','false');
  expect(f.requests.adDetails).toEqual(expect.arrayContaining([captured.id,missing.id]));expect(f.requests.mutations).toEqual([]);expect(externalImageRequests).toEqual([]);
});

test('shows answers and ad context, permits manual pause, and never offers resume for an opted-out lead',async({page})=>{
  await page.setViewportSize({width:390,height:844});const waiting=conversation('waiting-lead','Yash Test','WAITING_ANSWER'),opted=conversation('opted-out-lead','Neha Test','OPTED_OUT');
  const f=await workspace(page,{rules:[rule(true)],leads:[waiting,opted]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:/Incoming leads/}).click();
  await page.getByRole('article').filter({hasText:'Yash Test'}).getByRole('button',{name:'View lead',exact:true}).click();let dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Around 50 lakh');await expect(dialog).toContainText('Which location do you prefer?');
  await expect(dialog.getByRole('link',{name:'View original ad',exact:true})).toHaveAttribute('href','https://www.instagram.com/p/studio-ad/');
  await page.screenshot({path:test.info().outputPath('followup-questions-answers-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Pause this lead',exact:true}).click();await expect(dialog.getByRole('button',{name:'Resume this lead',exact:true})).toBeVisible();
  expect(f.requests.paused).toEqual([{id:waiting.id,paused:true}]);
  await dialog.getByRole('button',{name:'Resume this lead',exact:true}).click();await expect(dialog.getByRole('button',{name:'Pause this lead',exact:true})).toBeVisible();
  expect(f.requests.paused[1]).toEqual({id:waiting.id,paused:false});
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('article').filter({hasText:'Neha Test'}).getByRole('button',{name:'View lead',exact:true}).click();dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('status')).toContainText('This lead opted out.');
  await expect(dialog.getByRole('button',{name:'Resume this lead',exact:true})).toHaveCount(0);await expect(dialog.getByRole('button',{name:'Pause this lead',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('followup-lead-mobile.png'),fullPage:true});
});

for(const resolution of ['SENT','NOT_SENT'] as const)test(`requires explicit confirmation before resolving an uncertain message as ${resolution}`,async({page})=>{
  const lead=conversation('uncertain-lead','Rohan Test','NEEDS_REVIEW');const f=await workspace(page,{rules:[rule(true)],leads:[lead]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:/Incoming leads/}).click();await page.getByRole('button',{name:'View lead',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Acceptance is uncertain.');expect(f.requests.resolved).toEqual([]);
  await dialog.getByRole('button',{name:resolution==='SENT'?'Confirm already sent':'Confirm not sent and retry',exact:true}).click();
  await expect(dialog.getByRole('group',{name:'Confirm message resolution',exact:true})).toBeVisible();expect(f.requests.resolved).toEqual([]);
  await dialog.getByRole('button',{name:resolution==='SENT'?'Mark as already sent':'Confirm not sent and retry now',exact:true}).click();
  await expect(dialog.getByRole('group',{name:'Confirm message resolution',exact:true})).toHaveCount(0);
  expect(f.requests.resolved).toEqual([{id:'uncertain-question',resolution}]);
  await expect(dialog.locator('.wf-activity-item').getByText(resolution==='SENT'?'submitted':'queued',{exact:true})).toBeVisible();
  if(resolution==='SENT')await expect(dialog).toContainText('Confirmed by you');
});


test('confirms follow-up deletion, removes its leads, and clears its selected filter',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const first=rule(true),second={...rule(),id:'other-flow',name:'Other follow-up',triggerMessage:'A different automatic greeting'};
  const removed=conversation('remove-with-flow','Removed Guest','WAITING_ANSWER'),retained={...conversation('keep-with-flow','Retained Guest','PAUSED'),ruleId:second.id,ruleName:second.name};
  const f=await workspace(page,{rules:[first,second],leads:[removed,retained]});await page.goto('/whatsapp-followups');
  await page.getByRole('article').filter({has:page.getByRole('heading',{name:first.name,exact:true})}).getByRole('button',{name:'View leads',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Filter leads by follow-up flow',exact:true})).toHaveValue(first.id);
  await page.getByRole('button',{name:/Follow-up flows/}).click();
  await page.getByRole('button',{name:'Delete follow-up '+first.name,exact:true}).click();let dialog=page.getByRole('dialog',{name:'Delete follow-up?',exact:true});
  await expect(dialog).toContainText('its incoming leads, answers, and recorded message history');await expect(dialog.getByRole('button',{name:'Cancel',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);expect(f.requests.deletedRules).toEqual([]);
  await page.getByRole('button',{name:'Delete follow-up '+first.name,exact:true}).click();dialog=page.getByRole('dialog',{name:'Delete follow-up?',exact:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:test.info().outputPath('delete-followup-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Delete follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading',{name:first.name,exact:true})).toHaveCount(0);await expect(page.getByRole('heading',{name:second.name,exact:true})).toBeVisible();
  expect(f.requests.deletedRules).toEqual([first.id]);expect(f.leads.map(lead=>lead.id)).toEqual([retained.id]);
  await page.getByRole('button',{name:/Incoming leads/}).click();await expect(page.getByRole('combobox',{name:'Filter leads by follow-up flow',exact:true})).toHaveValue('');
  await expect(page.getByRole('article')).toHaveCount(1);await expect(page.getByRole('article')).toContainText(retained.name);await expect(page.getByLabel('Lead follow-up overview')).toContainText('1 leads');
});

test('deletes an incoming lead only after confirmation and refreshes the remaining lead count',async({page})=>{
  await page.setViewportSize({width:390,height:844});const first=conversation('delete-row-lead','Delete Row Guest','WAITING_ANSWER'),second=conversation('keep-row-lead','Keep Row Guest','PAUSED');
  const f=await workspace(page,{rules:[{...rule(true),conversationCount:2}],leads:[first,second]});await page.goto('/whatsapp-followups');await page.getByRole('button',{name:/Incoming leads/}).click();
  let row=page.getByRole('article').filter({hasText:first.name});await expect(row.getByRole('button',{name:'View lead',exact:true})).toBeVisible();
  await row.getByRole('button',{name:/Delete lead/}).click();let dialog=page.getByRole('dialog',{name:'Delete lead?',exact:true});
  await expect(dialog).toContainText(first.name);await expect(dialog).toContainText('A future new enquiry can start a fresh follow-up.');await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  expect(f.requests.deletedLeads).toEqual([]);await expect(row).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:test.info().outputPath('delete-lead-row-mobile.png'),fullPage:true});
  await row.getByRole('button',{name:/Delete lead/}).click();dialog=page.getByRole('dialog',{name:'Delete lead?',exact:true});await dialog.getByRole('button',{name:'Delete lead',exact:true}).click();
  await expect(dialog).toHaveCount(0);await expect(row).toHaveCount(0);await expect(page.getByRole('article')).toContainText(second.name);await expect(page.getByLabel('Lead follow-up overview')).toContainText('1 leads');
  expect(f.requests.deletedLeads).toEqual([first.id]);expect(f.rules).toHaveLength(1);expect(f.rules[0].conversationCount).toBe(1);
});

test('keeps failed deletions reviewable and blocks dismiss or repeat submission while deleting from lead detail',async({page})=>{
  const lead=conversation('delete-detail-lead','Opted Out Guest','OPTED_OUT');let finish!:()=>void;
  const options={rules:[rule(true)],leads:[lead],deleteError:'A WhatsApp message is being sent. Try again after it finishes.',beforeDelete:undefined as undefined|(()=>Promise<void>)};
  const f=await workspace(page,options);await page.goto('/whatsapp-followups');await page.getByRole('button',{name:/Incoming leads/}).click();await page.getByRole('button',{name:'View lead',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:/Delete lead/}).click();let dialog=page.getByRole('dialog',{name:'Delete lead?',exact:true});await expect(dialog).toContainText('Their opt-out will remain in place.');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await expect(page.getByRole('dialog',{name:lead.name,exact:true})).toBeVisible();
  await page.getByRole('dialog').getByRole('button',{name:/Delete lead/}).click();dialog=page.getByRole('dialog',{name:'Delete lead?',exact:true});await dialog.getByRole('button',{name:'Delete lead',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText(options.deleteError);expect(f.leads).toHaveLength(1);expect(f.requests.deletedLeads).toEqual([lead.id]);
  options.deleteError='';options.beforeDelete=()=>new Promise<void>(resolve=>{finish=resolve;});
  await dialog.getByRole('button',{name:'Delete lead',exact:true}).click();await expect.poll(()=>f.requests.deletedLeads.length).toBe(2);
  await expect(dialog.getByRole('button',{name:'Delete lead',exact:true})).toBeDisabled();await expect(dialog.getByRole('button',{name:'Cancel',exact:true})).toBeDisabled();
  await page.keyboard.press('Escape');await expect(dialog).toBeVisible();expect(f.requests.deletedLeads).toHaveLength(2);finish();
  await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('heading',{name:'Waiting for new enquiries',exact:true})).toBeVisible();expect(f.leads).toHaveLength(0);
});


test('receives enquiries on one account and selects sharing contacts and notifications from another',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page);await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Create follow-up',exact:true}).first().click();const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Two account resort leads');
  await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[0].id);
  await dialog.getByLabel('Fallback project name').fill('Shubhkadam Resorts');await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill('Thank you for your stay enquiry!');
  await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();
  const sharing=dialog.getByRole('combobox',{name:'Account that shares leads and notifications',exact:true});await expect(sharing).toHaveValue(accounts[0].id);
  await sharing.selectOption(accounts[1].id);await expect(dialog.getByRole('checkbox',{name:/Sales team/})).toHaveCount(0);await dialog.getByRole('checkbox',{name:/Branch team/}).check();
  await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await dialog.getByRole('group',{name:'Executive follow-up notification recipient',exact:true}).getByRole('radio',{name:/Branch executive/}).check();
  await dialog.getByRole('group',{name:'Your follow-up notification recipient',exact:true}).getByRole('radio',{name:/Branch owner/}).check();
  const review=dialog.locator('.wf-review');await expect(review).toContainText('Receives leads and asks questions');await expect(review).toContainText(accounts[0].phone);await expect(review).toContainText('Shares leads and notifications');await expect(review).toContainText(accounts[1].phone);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:test.info().outputPath('dual-account-review-mobile.png'),fullPage:true});
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.created[0]).toMatchObject({accountId:accounts[0].id,sharingAccountId:accounts[1].id,recipients:[{phone:contacts[accounts[1].id][0].phone}],executiveNotificationPhone:contacts[accounts[1].id][1].phone,notificationPhone:contacts[accounts[1].id][2].phone});
  await expect(page.getByRole('article')).toContainText('Receives and follows up:');await expect(page.getByRole('article')).toContainText('Shares and notifies:');await expect(page.getByRole('article')).toContainText(accounts[1].phone);
  const lead={...conversation('dual-account-lead','Dual Account Guest','WAITING_ANSWER'),ruleId:'new-flow',sharingAccountId:accounts[1].id};f.leads.push(lead);
  await page.getByRole('button',{name:/Incoming leads/}).click();await page.getByRole('button',{name:'View lead',exact:true}).click();const detail=page.getByRole('dialog');
  await expect(detail.locator('.wf-detail-facts')).toContainText(accounts[0].phone);await expect(detail.locator('.wf-detail-facts')).toContainText(accounts[1].phone);
});

test('changing sharing account clears its saved destinations and notification choices',async({page})=>{
  const saved={...rule(),sendTiming:'IMMEDIATE' as const,questions:[],greeting:'',sharingAccountId:accounts[0].id};const f=await workspace(page,{rules:[saved]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('checkbox',{name:/Sales team/})).toBeChecked();
  await dialog.getByRole('combobox',{name:'Account that shares leads and notifications',exact:true}).selectOption(accounts[1].id);
  await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Choose at least one lead recipient.');
  await dialog.getByRole('checkbox',{name:/Branch team/}).check();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog.getByRole('group',{name:'Executive follow-up notification recipient',exact:true}).getByRole('radio',{name:/Branch executive/})).not.toBeChecked();
  await expect(dialog.getByRole('group',{name:'Your follow-up notification recipient',exact:true}).getByRole('radio',{name:/Branch owner/})).not.toBeChecked();
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated[0]).toMatchObject({accountId:accounts[0].id,sharingAccountId:accounts[1].id,recipients:[{phone:contacts[accounts[1].id][0].phone}],executiveNotificationPhone:null,notificationPhone:null});
});

test('preserves sharing recipients when only receiving account changes and waits for disconnected sharing account',async({page})=>{
  const f=await workspace(page);await page.goto('/whatsapp-followups');await page.getByRole('button',{name:'Create follow-up',exact:true}).first().click();const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Independent account selections');await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[0].id);
  await dialog.getByLabel('Fallback project name').fill('Resort');await dialog.getByLabel('Ad automatic message to match',{exact:true}).fill('A unique resort message');await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('combobox',{name:'Account that shares leads and notifications',exact:true}).selectOption(accounts[1].id);await dialog.getByRole('checkbox',{name:/Branch team/}).check();
  await dialog.getByRole('button',{name:'Back',exact:true}).click();await dialog.getByRole('combobox',{name:'Account that receives leads and asks questions',exact:true}).selectOption(accounts[1].id);
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await expect(dialog.getByRole('combobox',{name:'Account that shares leads and notifications',exact:true})).toHaveValue(accounts[1].id);await expect(dialog.getByRole('checkbox',{name:/Branch team/})).toBeChecked();
  await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();expect(f.requests.created[0]).toMatchObject({accountId:accounts[1].id,sharingAccountId:accounts[1].id});
});

test('requires both receiving and sharing accounts connected before activation',async({page})=>{
  const linked=accounts.map(account=>({...account,status:account.id===accounts[1].id?'DISCONNECTED':'CONNECTED'}));const saved={...rule(),sharingAccountId:accounts[1].id};
  await workspace(page,{rules:[saved],accounts:linked});await page.goto('/whatsapp-followups');await expect(page.getByRole('button',{name:'Activate follow-up',exact:true})).toBeDisabled();
  await expect(page.getByRole('article')).toContainText('Connect both selected accounts');
});
