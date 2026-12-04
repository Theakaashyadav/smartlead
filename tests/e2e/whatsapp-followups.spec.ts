import {test,expect,type Page} from '@playwright/test';
import type {FollowupConfig,FollowupConversation,FollowupConversationDetail,FollowupRule,FollowupState} from '../../src/lib/whatsapp-followup-shared';

const accounts=[
  {id:'followup-sales',name:'Sales WhatsApp',phone:'+919876543210',status:'CONNECTED',qrCode:null,lastError:null},
  {id:'followup-branch',name:'Branch WhatsApp',phone:'+919876543219',status:'CONNECTED',qrCode:null,lastError:null},
];
const contacts={
  [accounts[0].id]:[{name:'Sales team',phone:'120363111111111111@g.us',kind:'group'},{name:'Sales executive',phone:'+919876543211'},{name:'Sales owner',phone:'+919876543212'}],
  [accounts[1].id]:[{name:'Branch team',phone:'120363222222222222@g.us',kind:'group'},{name:'Branch executive',phone:'+919876543213'},{name:'Branch owner',phone:'+919876543214'}],
};
const iso=()=>new Date().toISOString();
const config=(accountId=accounts[0].id):FollowupConfig=>({accountId,name:'Property ad follow-up',fallbackProject:'Noida Studios',greeting:'Hello {name}, thank you for asking about {project}.',completionMessage:'Thank you. Our team will contact you.',questions:[{id:'budget',text:'What is your budget?'},{id:'location',text:'Which location do you prefer?'}],sendTiming:'AFTER_ANSWERS',recipients:[{...contacts[accountId][0],leadCount:1}],executiveNotificationPhone:contacts[accountId][1].phone,notificationPhone:contacts[accountId][2].phone,adMappings:[],reminderAfterMinutes:30,maxReminders:0,testMode:false});
const rule=(enabled=false):FollowupRule=>({...config(),id:'saved-flow',enabled,activatedAt:enabled?iso():null,createdAt:iso(),updatedAt:iso(),conversationCount:0});

function conversation(id:string,name:string,status:FollowupConversation['status']):FollowupConversationDetail{
  return {id,ruleId:'saved-flow',ruleName:'Property ad follow-up',accountId:accounts[0].id,name,phone:'+919876543215',project:'Noida Studios',status,forwardStatus:'NOT_READY',questionIndex:status==='WAITING_ANSWER'?1:0,questions:config().questions,answers:status==='WAITING_ANSWER'?[{questionId:'budget',question:'What is your budget?',answer:'Around 50 lakh',answeredAt:iso()}]:[],recipient:null,startedAt:iso(),lastInboundAt:iso(),lastOutboundAt:iso(),ad:{id:'studio-ad',title:'Noida Studio Launch',sourceUrl:'https://www.instagram.com/p/studio-ad/'},error:status==='NEEDS_REVIEW'?'WhatsApp acceptance is uncertain. Check the linked account before continuing.':null,messages:status==='NEEDS_REVIEW'?[{id:'uncertain-question',direction:'OUT',kind:'QUESTION',body:'What is your budget?',status:'UNCERTAIN',recipient:'+919876543215',createdAt:iso(),error:'Acceptance is uncertain.'}]:[{id:`${id}-inquiry`,direction:'IN',kind:'REPLY',body:'Please share more details about the studios.',status:'RECEIVED',recipient:'+919876543215',createdAt:iso(),error:null}]};
}

async function workspace(page:Page,options:{rules?:FollowupRule[];leads?:FollowupConversationDetail[]}={}){
  const rules=options.rules||[],leads=options.leads||[];
  const requests={created:[] as FollowupConfig[],updated:[] as FollowupConfig[],enabled:[] as {id:string;enabled:boolean}[],testMode:[] as {id:string;testMode:boolean}[],paused:[] as {id:string;paused:boolean}[],resolved:[] as {id:string;resolution:'SENT'|'NOT_SENT'}[],contacts:[] as string[],refresh:[] as string[]};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'followup-ui',name:'Follow-up workspace'},workerRunning:true,workerMessage:null,whatsappLoginMode:'qr',account:accounts[0],accounts,sheets:[]};
  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:state}}));
  await page.route(/\/api\/simple\/contacts(?:\?.*)?$/,route=>{
    const accountId=new URL(route.request().url()).searchParams.get('accountId')||'';requests.contacts.push(accountId);
    return route.fulfill({json:{data:{contacts:contacts[accountId]||[],updatedAt:iso()}}});
  });
  await page.route('**/api/simple/contacts/refresh',route=>{requests.refresh.push(route.request().postDataJSON()?.accountId||'');return route.fulfill({json:{data:{refreshing:true}}});});
  await page.route(/\/api\/simple\/whatsapp-followups(?:\/[^?]*)?(?:\?.*)?$/,route=>{
    const url=new URL(route.request().url()),method=route.request().method();
    const path=url.pathname.slice('/api/simple/whatsapp-followups'.length).split('/').filter(Boolean);
    const respond=(data:unknown)=>route.fulfill({json:{data}});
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
  return {rules,leads,requests};
}

test('creates an ad-only flow with ordered questions, account-scoped recipients, and explicit activation',async({page})=>{
  await page.setViewportSize({width:390,height:844});const f=await workspace(page);await page.goto('/dashboard');
  await page.getByRole('link',{name:'Follow-ups',exact:true}).click();await expect(page).toHaveURL(/\/whatsapp-followups$/);
  await expect(page.getByRole('heading',{name:'WhatsApp lead follow-ups',exact:true})).toBeVisible();
  await expect(page.getByText('With Test mode off, new individual chats require Meta or Instagram ad information.',{exact:false})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.getByRole('button',{name:'Create follow-up',exact:true}).first().click();const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('New flows are saved paused.');
  await dialog.getByLabel('Follow-up name',{exact:true}).fill('Branch property enquiries');
  await dialog.getByRole('combobox',{name:'WhatsApp account for follow-up',exact:true}).selectOption(accounts[1].id);
  await dialog.getByLabel('Fallback project name').fill('Branch Residences');
  await dialog.getByRole('button',{name:'Add ad mapping',exact:true}).click();
  await dialog.getByLabel('Ad match 1',{exact:true}).fill('branch-ad-42');await dialog.getByLabel('Project for ad 1',{exact:true}).fill('Riverside Homes');
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await dialog.getByLabel('Greeting message').fill('Welcome {name}! Thank you for asking about {project}.');
  await dialog.getByRole('textbox',{name:'Question 1',exact:true}).fill('Which location do you prefer?');
  await dialog.getByRole('button',{name:'Add question',exact:true}).click();await dialog.getByRole('textbox',{name:'Question 2',exact:true}).fill('What is your budget?');
  await dialog.getByRole('button',{name:'Move question 2 up',exact:true}).click();
  await expect(dialog.getByRole('textbox',{name:'Question 1',exact:true})).toHaveValue('What is your budget?');
  await expect(dialog.getByRole('radio',{name:/After all questions are answered/})).toBeChecked();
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
  expect(f.requests.created).toHaveLength(1);expect(f.requests.created[0]).toMatchObject({accountId:accounts[1].id,name:'Branch property enquiries',fallbackProject:'Branch Residences',sendTiming:'AFTER_ANSWERS',questions:[{text:'What is your budget?'},{text:'Which location do you prefer?'}],recipients:[{name:'Branch team',phone:contacts[accounts[1].id][0].phone,leadCount:2}],executiveNotificationPhone:contacts[accounts[1].id][1].phone,notificationPhone:contacts[accounts[1].id][2].phone,adMappings:[{match:'branch-ad-42',project:'Riverside Homes'}],maxReminders:2,reminderAfterMinutes:30});
  expect(new Set(f.requests.created[0].questions.map(question=>question.id)).size).toBe(2);expect(f.requests.created[0].testMode).toBe(false);
  expect(f.requests.created[0]).not.toHaveProperty('enabled');expect(f.requests.enabled).toEqual([]);
  await expect(page.getByRole('status')).toContainText('saved paused');
  await page.getByRole('button',{name:'Activate follow-up',exact:true}).click();
  await expect(page.getByRole('article').getByText('Active',{exact:true})).toBeVisible();expect(f.requests.enabled).toEqual([{id:'new-flow',enabled:true}]);
  await page.screenshot({path:test.info().outputPath('followup-section-mobile.png'),fullPage:true});
  expect(f.requests.contacts.length).toBeGreaterThan(0);expect(f.requests.contacts.every(id=>id===accounts[1].id)).toBe(true);expect(f.requests.refresh.every(id=>id===accounts[1].id)).toBe(true);
});

test('immediate sharing previews only identity fields and edits do not activate a paused flow',async({page})=>{
  const f=await workspace(page,{rules:[rule()]});await page.goto('/whatsapp-followups');
  await page.getByRole('button',{name:'Edit follow-up',exact:true}).click();const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('combobox',{name:'WhatsApp account for follow-up',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Next: questions',exact:true}).click();
  await dialog.getByRole('radio',{name:/Immediately when the lead arrives/}).check();
  await dialog.getByRole('button',{name:'Next: recipients',exact:true}).click();await dialog.getByRole('button',{name:'Next: notifications',exact:true}).click();
  await expect(dialog.locator('.wf-preview pre')).toContainText('Name: WhatsApp contact name');
  await expect(dialog.locator('.wf-preview pre')).not.toContainText('What is your budget?');await expect(dialog.locator('.wf-preview pre')).not.toContainText('Which location do you prefer?');
  await dialog.getByRole('button',{name:'Save follow-up',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(f.requests.updated).toHaveLength(1);expect(f.requests.updated[0]).toMatchObject({accountId:accounts[0].id,sendTiming:'IMMEDIATE'});expect(f.requests.enabled).toEqual([]);
  await expect(page.getByRole('button',{name:'Activate follow-up',exact:true})).toBeVisible();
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
  await expect(card).toContainText('Off starts only new Meta or Instagram ad enquiries.');await expect(card.getByText('Active',{exact:true})).toBeVisible();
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
