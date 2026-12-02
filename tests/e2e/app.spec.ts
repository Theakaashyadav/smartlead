import { test, expect } from '@playwright/test';
import { FEEDBACK_STATUSES } from '../../src/lib/feedback-statuses';
import type { Page } from '@playwright/test';
async function login(page:any){await page.goto('/login');await page.getByRole('button',{name:'Log in',exact:true}).click();await expect(page).toHaveURL(/dashboard/);await expect(page.getByRole('heading',{name:'Your leads. Sent automatically.'})).toBeVisible();}
async function expectCentered(page:any){
  const box=await page.getByRole('dialog').boundingBox();const viewport=page.viewportSize();
  expect(box).not.toBeNull();expect(Math.abs(box.x+box.width/2-viewport.width/2)).toBeLessThanOrEqual(2);expect(Math.abs(box.y+box.height/2-viewport.height/2)).toBeLessThanOrEqual(2);
}

async function testFlowWorkspace(page:Page,connected=true){
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,whatsappLoginMode:'qr',account:connected?{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null}:null,sheets:[]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  await page.route('**/api/simple/contacts',route=>route.fulfill({json:{data:{contacts:[]}}}));
  await page.route('**/api/simple/contacts/refresh',route=>route.fulfill({json:{data:{refreshing:true}}}));
}

async function fillTestFlow(page:Page){
  await page.getByRole('button',{name:'Test lead flow',exact:true}).click();
  await page.getByLabel('Test recipient name',{exact:true}).fill('Aman Test');
  await page.getByLabel('Test recipient phone number',{exact:true}).fill('+919876543211');
  await page.getByRole('button',{name:'Add recipient',exact:true}).click();
  await page.getByRole('button',{name:'Next: executive number',exact:true}).click();
  await page.getByLabel('Executive WhatsApp number',{exact:true}).fill('+919876543211');
  await page.getByRole('button',{name:'Next: your number',exact:true}).click();
  await page.getByLabel('Your WhatsApp number',{exact:true}).fill('+919876543211');
}

test('test lead flow runs all three roles without a sheet and preserves wizard inputs before a single send',async({page})=>{
  await testFlowWorkspace(page);
  const stage=()=>({status:'WAITING' as string});
  const run={id:'test-run-complete',status:'QUEUED',recipients:[{name:'Aman Test',phone:'+919876543211',lead:stage(),executive:stage(),owner:stage()}],executiveNotificationPhone:'+919876543211',notificationPhone:'+919876543211',error:null,workerMessage:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  let posts=0,saved:any,releasePost!:()=>void;
  const pendingPost=new Promise<void>(resolve=>{releasePost=resolve;});
  await page.route('**/api/simple/test-flow',async route=>{posts++;saved=route.request().postDataJSON();await pendingPost;await route.fulfill({json:{data:run}});});
  await page.route('**/api/simple/test-flow/test-run-complete',route=>route.fulfill({json:{data:run}}));
  await login(page);await expect(page.getByRole('button',{name:'Test lead flow',exact:true})).toHaveCount(1);
  await fillTestFlow(page);expect(posts).toBe(0);
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await expect(page.getByLabel('Executive WhatsApp number',{exact:true})).toHaveValue('+919876543211');
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await expect(page.getByText('Aman Test',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Next: executive number',exact:true}).click();
  await expect(page.getByLabel('Executive WhatsApp number',{exact:true})).toHaveValue('+919876543211');
  await page.getByRole('button',{name:'Next: your number',exact:true}).click();
  await expect(page.getByLabel('Your WhatsApp number',{exact:true})).toHaveValue('+919876543211');
  await expect(page.getByRole('dialog')).toContainText('SmartLead Test Lead');
  await expect(page.getByRole('dialog')).toContainText('0000000000');
  await page.setViewportSize({width:390,height:844});await expectCentered(page);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:'data/test-lead-flow-mobile-preview.png',fullPage:true});
  const send=page.getByRole('button',{name:'Send test lead',exact:true});await send.click();
  await expect.poll(()=>posts).toBe(1);await expect(send).toHaveCount(0);await expect(page.getByRole('dialog')).toContainText('Starting your test');await page.keyboard.press('Enter');expect(posts).toBe(1);
  expect(saved).toMatchObject({recipients:[{name:'Aman Test',phone:'+919876543211'}],executiveNotificationPhone:'+919876543211',notificationPhone:'+919876543211'});
  expect(saved.requestId).toMatch(/^[0-9a-f-]{36}$/i);
  releasePost();await expect(page.getByText('Lead to recipient',{exact:true})).toBeVisible();
  run.status='RUNNING';run.recipients[0].lead.status='SUBMITTED';run.recipients[0].executive.status='PROCESSING';
  await expect(page.getByText('Accepted by WhatsApp',{exact:true})).toHaveCount(1,{timeout:10000});
  run.recipients[0].executive.status='SUBMITTED';run.recipients[0].owner.status='PROCESSING';
  await expect(page.getByText('Accepted by WhatsApp',{exact:true})).toHaveCount(2,{timeout:10000});
  run.status='COMPLETED';run.recipients[0].owner.status='SUBMITTED';
  await expect(page.getByText('Test completed. The sample lead and both notifications were accepted by WhatsApp.',{exact:true})).toBeVisible({timeout:10000});
  await expect(page.getByText('Accepted by WhatsApp',{exact:true})).toHaveCount(3);expect(posts).toBe(1);
  await page.screenshot({path:'data/test-lead-flow-mobile-complete.png',fullPage:true});
});

test('test lead flow holds an uncertain notification without resending or claiming completion',async({page})=>{
  await testFlowWorkspace(page);let posts=0;
  const error='Executive notification acceptance is uncertain. Check WhatsApp before starting another test.';
  const run={id:'test-run-uncertain',status:'UNCERTAIN',recipients:[{name:'Aman Test',phone:'+919876543211',lead:{status:'SUBMITTED',providerMessageId:'test-lead-receipt'},executive:{status:'UNCERTAIN',error},owner:{status:'WAITING'}}],executiveNotificationPhone:'+919876543211',notificationPhone:'+919876543211',error,workerMessage:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  await page.route('**/api/simple/test-flow',route=>{posts++;return route.fulfill({json:{data:run}});});
  await page.route('**/api/simple/test-flow/test-run-uncertain',route=>route.fulfill({json:{data:run}}));
  await login(page);await fillTestFlow(page);await page.getByRole('button',{name:'Send test lead',exact:true}).click();
  await expect(page.getByText('A test message may have been sent. Check WhatsApp before starting another test.',{exact:true})).toBeVisible();
  await expect(page.getByText('Accepted by WhatsApp',{exact:true})).toHaveCount(1);
  await expect(page.getByText('Test completed.',{exact:false})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Send test lead',exact:true})).toHaveCount(0);
  await page.keyboard.press('Enter');expect(posts).toBe(1);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();await page.getByRole('button',{name:'Test lead flow',exact:true}).click();expect(posts).toBe(1);
});

test('test lead flow asks to connect WhatsApp without asking for a sheet',async({page})=>{
  await testFlowWorkspace(page,false);let posts=0;
  await page.route('**/api/simple/test-flow',route=>{posts++;return route.fulfill({json:{data:{}}});});
  await login(page);await page.getByRole('button',{name:'Test lead flow',exact:true}).click();
  await expect(page.getByRole('dialog').getByRole('link',{name:'Connect WhatsApp',exact:false})).toHaveAttribute('href','/whatsapp');
  await expect(page.getByRole('dialog').getByRole('button',{name:'Connect sheet',exact:false})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Send test lead',exact:true})).toHaveCount(0);expect(posts).toBe(0);
});

test('two organisation owners create separate accounts and keep their connections when switching logins',async({page,browser})=>{
  const suffix=Date.now().toString().slice(-9);const phone=`9${suffix}`,otherPhone=`8${suffix}`,pin='4826';
  await page.goto('/login');
  await expect(page.getByLabel('Phone number',{exact:false})).toBeVisible();await expect(page.getByLabel(/^PIN/)).toBeVisible();
  await page.screenshot({path:'data/phone-login-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'data/phone-login-mobile.png',fullPage:true});await page.setViewportSize({width:1440,height:1050});
  await page.getByRole('link',{name:'Create an account',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Create your organisation'})).toBeVisible();
  await page.screenshot({path:'data/simple-registration-desktop.png',fullPage:true});
  await page.getByLabel('Your name',{exact:true}).fill('Manager One');await page.getByLabel('Organisation name',{exact:true}).fill('Agency One');
  await page.getByLabel('Phone number',{exact:false}).fill(phone);await page.getByLabel(/^PIN/).fill(pin);await page.getByLabel('Confirm PIN',{exact:true}).fill(pin);
  await page.getByRole('button',{name:'Create organisation account'}).click();await expect(page).toHaveURL(/dashboard/);
  await expect(page.getByLabel('Current organisation')).toContainText('Agency One');await expect(page.getByLabel('Current organisation')).toContainText(phone);
  const one=(await (await page.request.get('/api/simple/state')).json()).data;expect(one.sheets).toEqual([]);expect(one.account).toBeNull();
  await page.request.post('/api/simple/whatsapp/connect');
  const connectionOne=(await (await page.request.get('/api/simple/state')).json()).data.account;
  const context=await browser.newContext();const other=await context.newPage();
  try{
    await other.goto(new URL('/register',page.url()).href);
    await other.getByLabel('Your name',{exact:true}).fill('Manager Two');await other.getByLabel('Organisation name',{exact:true}).fill('Agency Two');
    await other.getByLabel('Phone number',{exact:false}).fill(otherPhone);await other.getByLabel(/^PIN/).fill(pin);await other.getByLabel('Confirm PIN',{exact:true}).fill(pin);
    await other.getByRole('button',{name:'Create organisation account'}).click();await expect(other).toHaveURL(/dashboard/);
    await expect(other.getByLabel('Current organisation')).toContainText('Agency Two');
    const two=(await (await other.request.get('/api/simple/state')).json()).data;expect(two.organization.id).not.toBe(one.organization.id);expect(two.sheets).toEqual([]);expect(two.account).toBeNull();
    expect((await other.request.get(`/api/whatsapp/${connectionOne.id}/qr`)).status()).toBe(404);
    await other.request.post('/api/simple/whatsapp/connect');const connectionTwo=(await (await other.request.get('/api/simple/state')).json()).data.account;
    expect(connectionTwo.id).not.toBe(connectionOne.id);
    await page.getByRole('button',{name:'Sign out'}).click();await expect(page).toHaveURL(/login/);
    await page.getByLabel('Phone number',{exact:false}).fill(phone);await page.getByLabel(/^PIN/).fill(pin);await page.getByRole('button',{name:'Log in',exact:true}).click();
    await expect(page).toHaveURL(/dashboard/);await expect(page.getByLabel('Current organisation')).toContainText('Agency One');
    expect((await (await page.request.get('/api/simple/state')).json()).data.account.id).toBe(connectionOne.id);
    await page.getByRole('button',{name:'Login & PIN',exact:true}).click();
    await page.getByLabel('Current PIN',{exact:true}).fill(pin);await page.getByLabel('New PIN',{exact:false}).fill('0482');await page.getByLabel('Confirm PIN',{exact:true}).fill('0482');
    await page.getByRole('button',{name:'Save phone & PIN'}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button',{name:'Sign out'}).click();await expect(page).toHaveURL(/login/);
    await page.getByLabel('Phone number',{exact:false}).fill(phone);await page.getByLabel(/^PIN/).fill(pin);await page.getByRole('button',{name:'Log in',exact:true}).click();
    await expect(page.locator('.simple-login').getByRole('alert')).toContainText('Phone number, PIN, or verification code is incorrect');
    await page.getByLabel(/^PIN/).fill('0482');await page.getByRole('button',{name:'Log in',exact:true}).click();await expect(page).toHaveURL(/dashboard/);
    expect((await (await page.request.get('/api/simple/state')).json()).data.account.id).toBe(connectionOne.id);
  }finally{await context.close();}
});

test('login opens two connection cards and the real local connection pages',async({page})=>{
  await login(page);
  await expect(page.locator('.simple-connect-card')).toHaveCount(2);
  await expect(page.getByRole('link',{name:'Connect Sheets',exact:false})).toBeVisible();
  await expect(page.getByRole('link',{name:'Connect WhatsApp',exact:false})).toBeVisible();
  await page.screenshot({path:'data/simple-dashboard-desktop.png',fullPage:true});
  await page.getByRole('link',{name:'Connect Sheets',exact:false}).click();
  await expect(page.getByRole('heading',{name:'Your Google Sheets'})).toBeVisible();
  await page.getByRole('button',{name:/^Connect (?:another )?sheet$/}).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByLabel('Google Sheets link')).toBeVisible();
  await expect(page.getByRole('heading',{name:'Connect Google once'})).toHaveCount(0);
  await expect(page.getByLabel('Google service-account key')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Continue',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('link',{name:'WhatsApp',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Your WhatsApp'})).toBeVisible();
  await expect(page.getByText('One account for all your connected sheets.')).toBeVisible();
  await expect(page.getByRole('heading',{name:/Link WhatsApp Web|WhatsApp connected/})).toBeVisible();
  const connection=await (await page.request.get('/api/simple/state')).json();
  if(connection.data.whatsappLoginMode==='background'||connection.data.whatsappLoginMode==='qr'){
    await expect(page.getByRole('button',{name:'Open WhatsApp Web',exact:true})).toHaveCount(0);
    if(connection.data.account?.status==='CONNECTED')await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeVisible();
    else await expect(page.getByRole('button',{name:/^(Connect WhatsApp|Waiting for scan|Try again)$/})).toBeVisible();
    await expect(page.getByText('Keep it open.',{exact:false})).toHaveCount(0);
  }else{
    await expect(page.getByRole('button',{name:'Open WhatsApp Web',exact:true})).toBeVisible();
    await expect(page.getByRole('img',{name:/Scan this QR code/})).toHaveCount(0);
  }
});

test('a pasted sheet link offers Apps Script code and checks access before connecting',async({page})=>{
  const sheet={id:'script-sheet-test',name:'Private leads',worksheetName:'Incoming',appsScriptConnected:true,enabled:false,leadCount:0,recipients:[],lastSyncError:null};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null},sheets:[] as typeof sheet[]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));await page.route('**/api/simple/contacts',route=>route.fulfill({json:{data:{contacts:[]}}}));await page.route('**/api/simple/contacts/refresh',route=>route.fulfill({json:{data:{refreshing:true}}}));
  const url='https://docs.google.com/spreadsheets/d/script-test-spreadsheet-123456789/edit#gid=42';
  let prepared:any;let checked:any;let saved:any;let popups=0;page.on('popup',()=>{popups++;});
  await page.route('**/api/simple/sheets/script',route=>{prepared=route.request().postDataJSON();return route.fulfill({json:{data:{setupId:'test-setup',sheetUrl:url,code:'function doPost(e) { return ContentService.createTextOutput("test"); }'}}});});
  await page.route('**/api/simple/sheets/script/check',route=>{checked=route.request().postDataJSON();return route.fulfill({json:{data:{scriptSetupId:'test-setup',spreadsheetId:'script-test-spreadsheet-123456789',title:'Private leads',gid:42,canRead:true,canWrite:true,tabs:[{id:0,name:'Other',headers:['Full Name','Phone Number']},{id:42,name:'Incoming',headers:['Name','Phone']}]}}});});
  await page.route('**/api/simple/sheets',route=>{saved=route.request().postDataJSON();state.sheets=[sheet];return route.fulfill({json:{data:{id:sheet.id}}});});
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Connect sheet',exact:true}).first().click();await page.getByLabel('Google Sheets link').fill(url);await page.getByLabel('Project name',{exact:true}).fill('Corbett Meadows');
  await expect(page.getByRole('switch',{name:'Send feedback link',exact:true})).toBeChecked();await page.getByRole('switch',{name:'Send feedback link',exact:true}).click();
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByLabel('Apps Script code')).toContainText('function doPost');await expect(page.getByRole('button',{name:'Copy Apps Script code'})).toBeVisible();expect(checked).toBeUndefined();
  await expect(page.getByRole('dialog')).toContainText('Who has access: Anyone');await page.screenshot({path:'data/apps-script-setup-desktop.png',fullPage:true});
  const endpoint='https://script.google.com/macros/s/AKfycb_test_deployment_123456789/exec';await page.getByLabel('Apps Script web app URL').fill(endpoint);await page.getByRole('button',{name:'Check connection',exact:true}).click();
  await expect(page.getByRole('status')).toContainText('Spreadsheet access confirmed');await expect(page.getByLabel('Sheet tab')).toHaveValue('42');await expect(page.getByLabel('Customer name column')).toHaveValue('Name');await expect(page.getByLabel('Phone number column')).toHaveValue('Phone');
  await expect(page.getByRole('switch',{name:'Send feedback link',exact:true})).not.toBeChecked();
  await page.getByRole('dialog').getByRole('button',{name:'Connect sheet',exact:true}).click();await expect(page.getByRole('heading',{name:'Who should receive these leads?'})).toBeVisible();
  expect(prepared).toEqual({url});expect(checked).toEqual({setupId:'test-setup',endpoint});expect(saved).toEqual({scriptSetupId:'test-setup',spreadsheetId:'script-test-spreadsheet-123456789',worksheetId:42,columnMapping:{customerName:'Name',mobile:'Phone'},project:'Corbett Meadows',sendFeedbackLink:false});expect(popups).toBe(0);
});

test('Apps Script reconnect keeps the existing sheet and recipients',async({page})=>{
  const sheet={id:'existing-sheet',name:'Existing leads',worksheetName:'Incoming',sendFeedbackLink:false,appsScriptConnected:false,enabled:false,leadCount:9,recipients:[{name:'Person',phone:'+919876543210'}],lastSyncError:null};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:null,sheets:[sheet]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));let prepared:any;
  await page.route('**/api/simple/sheets/script',route=>{prepared=route.request().postDataJSON();return route.fulfill({json:{data:{setupId:'existing-setup',sheetUrl:'https://docs.google.com/spreadsheets/d/existing-test-spreadsheet-123456789/edit#gid=42',code:'function doPost(e) {}'}}});});
  await page.route('**/api/simple/sheets/script/check',route=>route.fulfill({json:{data:{scriptSetupId:'existing-setup',spreadsheetId:'existing-test-spreadsheet-123456789',title:sheet.name,gid:42,canRead:true,canWrite:true,tabs:[{id:42,name:'Incoming',headers:['Name','Phone']}]}}}));
  await page.route('**/api/simple/sheets',route=>{expect(route.request().postDataJSON().sendFeedbackLink).toBe(false);sheet.appsScriptConnected=true;return route.fulfill({json:{data:{id:sheet.id,reauthorized:true}}});});
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Connect Apps Script',exact:true}).click();await expect(page.getByLabel('Apps Script code')).toBeVisible();expect(prepared).toEqual({sheetId:sheet.id});
  await page.getByLabel('Apps Script web app URL').fill('https://script.google.com/macros/s/AKfycb_test_deployment_123456789/exec');await page.getByRole('button',{name:'Check connection',exact:true}).click();await expect(page.getByRole('switch',{name:'Send feedback link',exact:true})).not.toBeChecked();await page.getByRole('button',{name:'Save connection',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('button',{name:'Reconnect Apps Script',exact:true})).toBeVisible();await expect(page.getByText('9 leads imported',{exact:true})).toBeVisible();await expect(page.getByText('Person (1 lead)',{exact:true})).toBeVisible();
});

test('Apps Script deployment errors keep the code and retry form available on mobile',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.route('**/api/simple/sheets/script',route=>route.fulfill({json:{data:{setupId:'test-setup',sheetUrl:'https://docs.google.com/spreadsheets/d/script-test-spreadsheet-123456789/edit',code:'function doPost(e) {}'}}}));
  await page.route('**/api/simple/sheets/script/check',route=>route.fulfill({status:400,json:{error:{message:'Deploy the script as a Web app, Execute as Me, with access set to Anyone.'}}}));
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Connect sheet',exact:true}).first().click();await page.getByLabel('Google Sheets link').fill('https://docs.google.com/spreadsheets/d/script-test-spreadsheet-123456789/edit');await page.getByLabel('Project name',{exact:true}).fill('Corbett Meadows');await page.getByRole('button',{name:'Continue',exact:true}).click();
  await page.getByLabel('Apps Script web app URL').fill('https://script.google.com/macros/s/AKfycb_test_deployment_123456789/exec');await page.getByRole('button',{name:'Check connection',exact:true}).click();await expect(page.getByRole('dialog').getByRole('alert')).toContainText('access set to Anyone');await expect(page.getByRole('button',{name:'Check connection',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:'data/apps-script-setup-mobile.png',fullPage:true});
});
test('an existing sheet project can be changed without reconnecting its script',async({page})=>{
  const sheet={id:'project-sheet',name:'Meta sheet title',project:'Old project',sendFeedbackLink:true,worksheetName:'Incoming',appsScriptConnected:true,enabled:false,leadCount:9,recipients:[],lastSyncError:null};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:null,sheets:[sheet]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));let saved:any;let scriptOpened=false;
  await page.route('**/api/simple/sheets/script',route=>{scriptOpened=true;return route.abort();});
  await page.route('**/api/simple/sheets/project-sheet/project',route=>{saved=route.request().postDataJSON();sheet.project=saved.project;sheet.sendFeedbackLink=saved.sendFeedbackLink;return route.fulfill({json:{data:{project:sheet.project,sendFeedbackLink:sheet.sendFeedbackLink}}});});
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Edit project',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Project name',exact:true})).toHaveValue('Old project');await page.getByRole('textbox',{name:'Project name',exact:true}).fill('Corbett Meadows');
  await expect(page.getByRole('dialog').getByRole('switch',{name:'Send feedback link',exact:true})).toBeChecked();await page.getByRole('dialog').getByRole('switch',{name:'Send feedback link',exact:true}).click();
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:'data/project-name-mobile.png',fullPage:true});
  await page.getByRole('button',{name:'Save project name',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('article')).toContainText('Project: Corbett Meadows');await expect(page.getByRole('heading',{name:'Meta sheet title',exact:true})).toBeVisible();expect(saved).toEqual({project:'Corbett Meadows',sendFeedbackLink:false});expect(scriptOpened).toBe(false);
  await expect(page.getByRole('switch',{name:'Send feedback link for Meta sheet title',exact:true})).not.toBeChecked();
});

test('feedback links switch live per sheet without reconnecting and keep the saved state after an error',async({page})=>{
  const sheet={id:'live-feedback-sheet',name:'Live feedback leads',project:'Corbett Meadows',sendFeedbackLink:undefined as boolean|undefined,worksheetName:'Incoming',appsScriptConnected:true,enabled:true,leadCount:2,recipients:[{name:'Aman',phone:'+919876543211'}],lastSyncError:null};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:false,account:null,sheets:[sheet]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  let requests=0,reconnects=0,recipientChanges=0;
  await page.route('**/api/simple/sheets/script',route=>{reconnects++;return route.abort();});
  await page.route('**/api/simple/sheets/live-feedback-sheet/recipients',route=>{recipientChanges++;return route.abort();});
  await page.route('**/api/simple/sheets/live-feedback-sheet/feedback-link',route=>{
    requests++;const saved=route.request().postDataJSON();expect(route.request().method()).toBe('PUT');
    if(requests===2)return route.fulfill({status:503,json:{error:{message:'Could not save the feedback link setting. Try again.'}}});
    sheet.sendFeedbackLink=saved.sendFeedbackLink;return route.fulfill({json:{data:{sendFeedbackLink:sheet.sendFeedbackLink}}});
  });
  await login(page);await page.goto('/sheets');
  const toggle=page.getByRole('switch',{name:'Send feedback link for Live feedback leads',exact:true});
  await expect(toggle).toBeChecked();await expect(toggle).toBeEnabled();await toggle.click();await expect(toggle).not.toBeChecked();
  await page.reload();await expect(toggle).not.toBeChecked();
  await toggle.click();await expect(page.locator('article').getByRole('alert')).toContainText('Could not save the feedback link setting. Try again.');await expect(toggle).not.toBeChecked();await expect(toggle).toBeEnabled();
  await toggle.click();await expect(toggle).toBeChecked();
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:'data/feedback-link-live-toggle-mobile.png',fullPage:true});
  expect(requests).toBe(3);expect(reconnects).toBe(0);expect(recipientChanges).toBe(0);expect(sheet.recipients).toHaveLength(1);expect(sheet.leadCount).toBe(2);
});

test('offline WhatsApp connections show an error and keep the retry button usable',async({page})=>{
  const workerMessage='WhatsApp connection service is offline. Start the SmartLead worker on your hosting server, then try again.';
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:false,workerMessage,whatsappLoginMode:'background',account:{id:'web',status:'CONNECTING',phone:null,qrCode:'data:image/png;base64,expired',lastError:null},sheets:[]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  let connections=0;
  await page.route('**/api/simple/whatsapp/connect',route=>{connections++;return route.fulfill({status:503,json:{error:{code:'WHATSAPP_WORKER_OFFLINE',message:workerMessage}}});});
  await login(page);await page.goto('/whatsapp');
  await expect(page.getByText('WhatsApp connection service is offline.',{exact:true})).toBeVisible();
  await expect(page.getByRole('status')).toHaveText(workerMessage);
  await expect(page.getByRole('img',{name:/Scan this QR code/})).toHaveCount(0);
  const connect=page.getByRole('button',{name:'Connect WhatsApp',exact:true});await expect(connect).toBeEnabled();await connect.click();
  await expect(page.locator('.simple-main').getByRole('alert')).toContainText(workerMessage);await expect(connect).toBeEnabled();expect(connections).toBe(1);
});

test('WhatsApp connect shows progress then the worker QR code without opening another window',async({page})=>{
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,whatsappLoginMode:'qr',account:null as null|{id:string;status:string;phone:null;qrCode:string|null;lastError:null},sheets:[]};
  let connections=0;let qrReady=false;let windows=0;page.on('popup',()=>{windows++;});
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>{
    if(state.account&&qrReady)state.account={...state.account,status:'WAITING_QR',qrCode:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQYQAAAAASUVORK5CYII='};
    return route.fulfill({json:{data:state}});
  });
  await page.route('**/api/simple/whatsapp/connect',route=>{connections++;state.account={id:'web',status:'CONNECTING',phone:null,qrCode:null,lastError:null};return route.fulfill({json:{data:{connecting:true}}});});
  await login(page);await page.goto('/whatsapp');await page.getByRole('button',{name:'Connect WhatsApp',exact:true}).click();
  await expect(page.getByText('Connecting to WhatsApp…',{exact:true})).toBeVisible();
  qrReady=true;
  await expect(page.getByRole('img',{name:/Scan this QR code/})).toBeVisible({timeout:10000});
  await expect(page.getByRole('button',{name:'Waiting for scan',exact:true})).toBeDisabled();
  await expect(page.getByText('On your phone, open WhatsApp → Linked devices → Link a device.',{exact:true})).toBeVisible();
  expect(connections).toBe(1);expect(windows).toBe(0);
});

test('contact picker saves consecutive lead counts in selection order and centers on desktop and mobile',async({page})=>{
  const contacts=[{name:'Akash',phone:'+919876543210'},{name:'Aman',phone:'+919876543211'}];
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null},sheets:[{id:'sheet-test',name:'My leads',worksheetName:'Sheet1',enabled:false,leadCount:0,recipients:[],lastSyncError:null}]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  await page.route('**/api/simple/contacts',route=>route.fulfill({json:{data:{contacts}}}));
  await page.route('**/api/simple/contacts/refresh',route=>route.fulfill({json:{data:{refreshing:true}}}));
  let saved:any;
  await page.route('**/api/simple/sheets/sheet-test/recipients',route=>{saved=route.request().postDataJSON();return route.fulfill({json:{data:{started:true}}});});
  await login(page);await page.goto('/sheets');
  await page.getByRole('button',{name:'Choose recipients'}).click();
  await page.getByRole('checkbox',{name:/Aman/}).check();
  await page.getByLabel('Leads per turn for Aman',{exact:true}).fill('2');
  await page.getByRole('checkbox',{name:/Akash/}).check();
  await page.getByLabel('Recipient name',{exact:true}).fill('New person');
  await page.getByLabel('Recipient phone number').fill('+919876543219');
  await page.getByRole('button',{name:'Add',exact:true}).click();
  await expect(page.getByText('3 selected',{exact:true})).toBeVisible();
  await expect(page.locator('.simple-selected-order')).toContainText('Aman (2 leads) → Akash (1 lead) → New person (1 lead) → repeat');
  await expectCentered(page);await page.screenshot({path:'data/recipient-counts-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await expectCentered(page);await page.screenshot({path:'data/recipient-counts-mobile.png',fullPage:true});
  await page.getByRole('button',{name:'Next: executive notifications'}).click();
  await expect(page.getByRole('heading',{name:'Send lead notifications to an executive?'})).toBeVisible();
  await expect(page.getByText('Message: New lead (Lead Name) shared to (Aman).',{exact:false})).toBeVisible();
  await page.getByLabel('Executive notification WhatsApp number',{exact:true}).fill('+919876543217');
  await expectCentered(page);await page.screenshot({path:'data/executive-notifications-mobile.png',fullPage:true});
  await page.getByRole('button',{name:'Next: your notifications'}).click();
  await expect(page.getByRole('heading',{name:'Where should your sent notifications go?'})).toBeVisible();
  await expect(page.getByText('Message: New lead (Lead Name, Phone Number) shared to (Aman) and executive also updated.',{exact:false})).toBeVisible();
  await page.getByLabel('Your notification WhatsApp number',{exact:true}).fill('+919876543218');
  await expectCentered(page);await page.screenshot({path:'data/sent-notifications-mobile.png',fullPage:true});
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await expect(page.getByLabel('Executive notification WhatsApp number',{exact:true})).toHaveValue('+919876543217');
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await expect(page.getByLabel('Leads per turn for Aman',{exact:true})).toHaveValue('2');
  await page.getByRole('button',{name:'Next: executive notifications'}).click();
  await expect(page.getByLabel('Executive notification WhatsApp number',{exact:true})).toHaveValue('+919876543217');
  await page.getByRole('button',{name:'Next: your notifications'}).click();
  await expect(page.getByLabel('Your notification WhatsApp number',{exact:true})).toHaveValue('+919876543218');
  await page.setViewportSize({width:1440,height:1050});await expectCentered(page);
  await page.getByRole('button',{name:'Save & start sending'}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(saved.recipients.map((p:any)=>p.phone)).toEqual(['+919876543211','+919876543210','+919876543219']);
  expect(saved.recipients.map((p:any)=>p.leadCount)).toEqual([2,1,1]);
  expect(saved.notificationPhone).toBe('+919876543218');
  expect(saved.executiveNotificationPhone).toBe('+919876543217');
});

test('saved phone names replace number labels without losing edited counts and survive reopening the picker',async({page})=>{
  const phone='+919876543210';let contacts=[{name:phone,phone}];
  const sheet={id:'saved-name-sheet',name:'Saved contacts',worksheetName:'Leads',enabled:false,leadCount:0,recipients:[{name:phone,phone,leadCount:2}],notificationPhone:'+919876543218',executiveNotificationPhone:'+919876543216' as string|null,lastSyncError:null};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null},sheets:[sheet]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  await page.route('**/api/simple/contacts',route=>route.fulfill({json:{data:{contacts}}}));
  await page.route('**/api/simple/contacts/refresh',route=>route.fulfill({json:{data:{refreshing:true}}}));
  await page.route('**/api/simple/sheets/saved-name-sheet/recipients',route=>{const saved=route.request().postDataJSON();sheet.recipients=saved.recipients;sheet.notificationPhone=saved.notificationPhone;sheet.executiveNotificationPhone=saved.executiveNotificationPhone;return route.fulfill({json:{data:{started:true}}});});
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Edit recipients',exact:true}).click();
  await page.getByLabel(`Leads per turn for ${phone}`,{exact:true}).fill('3');contacts=[{phone,name:'Aman Office'}];
  await expect(page.getByLabel('Leads per turn for Aman Office',{exact:true})).toHaveValue('3',{timeout:10000});
  await page.getByRole('button',{name:'Next: executive notifications'}).click();
  await expect(page.getByLabel('Executive notification WhatsApp number',{exact:true})).toHaveValue('+919876543216');
  await page.getByLabel('Executive notification WhatsApp number',{exact:true}).fill('');
  await page.getByRole('button',{name:'Next: your notifications'}).click();
  await expect(page.getByText('Message: New lead (Lead Name, Phone Number) shared to (Aman Office).',{exact:false})).toBeVisible();
  await expect(page.getByLabel('Your notification WhatsApp number',{exact:true})).toHaveValue('+919876543218');
  await page.getByLabel('Your notification WhatsApp number',{exact:true}).fill('+919876543217');
  await page.getByRole('button',{name:'Save & start sending'}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(sheet.recipients).toEqual([{name:'Aman Office',phone,leadCount:3}]);
  expect(sheet.executiveNotificationPhone).toBeNull();
  await page.getByRole('button',{name:'Edit recipients',exact:true}).click();await expect(page.getByLabel('Leads per turn for Aman Office',{exact:true})).toHaveValue('3');await expectCentered(page);
  await page.getByRole('button',{name:'Next: executive notifications'}).click();
  await expect(page.getByLabel('Executive notification WhatsApp number',{exact:true})).toHaveValue('');
  await page.getByRole('button',{name:'Next: your notifications'}).click();
  await expect(page.getByLabel('Your notification WhatsApp number',{exact:true})).toHaveValue('+919876543217');
  await page.getByRole('button',{name:'Close dialog'}).click();await page.getByRole('button',{name:'Login & PIN',exact:true}).click();await expectCentered(page);
});

test('an enabled sheet deletes immediately without requiring pause',async({page})=>{
  const sheet={id:'delete-active-sheet',name:'Active leads',worksheetName:'Incoming',enabled:true,leadCount:1,recipients:[{name:'Recipient',phone:'+919876543211'}],lastSyncError:null,delivery:{submitted:0,queued:1,failed:0,error:null}};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null},sheets:[sheet]};
  let deleted=0,paused=0;
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  await page.route('**/api/simple/sheets/delete-active-sheet/pause',route=>{paused++;return route.fulfill({json:{data:{paused:true}}});});
  await page.route('**/api/simple/sheets/delete-active-sheet',route=>{expect(route.request().method()).toBe('DELETE');deleted++;state.sheets=[];return route.fulfill({json:{data:{deleted:true}}});});
  await login(page);await page.goto('/sheets');await page.getByRole('button',{name:'Delete Active leads',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('Delete sheet?');
  await page.getByRole('dialog').getByRole('button',{name:'Delete sheet',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('heading',{name:'Active leads',exact:true})).toHaveCount(0);
  expect(deleted).toBe(1);expect(paused).toBe(0);
});

test('sheet cards show queued, submitted and failed sends',async({page})=>{
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:{id:'web',status:'CONNECTED',phone:'+919876543212',qrCode:null,lastError:null},sheets:[{id:'sheet-status',name:'My leads',worksheetName:'Sheet1',enabled:true,leadCount:6,recipients:[{name:'Person',phone:'+919876543210'}],lastSyncError:null,delivery:{submitted:3,queued:2,failed:1,error:'This phone number is not registered on WhatsApp.'}}]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));
  await login(page);await page.goto('/sheets');
  await expect(page.getByText('Some sends need checking',{exact:true})).toBeVisible();
  await expect(page.getByText('3 submitted to WhatsApp · 2 queued · 1 need checking',{exact:true})).toBeVisible();
  await expect(page.locator('article').getByRole('alert')).toHaveText('This phone number is not registered on WhatsApp.');
});
test('sheet update retry shows the script problem and clears waiting only after confirmation',async({page})=>{
  const error='Apps Script failed while saving the output cells. Reconnect Apps Script and deploy a new version.';
  const sheet={id:'sheet-retry',name:'Lead updates',worksheetName:'Incoming',enabled:false,appsScriptConnected:true,leadCount:1,recipients:[],lastSyncError:null,writeback:{pending:1,failed:0,error:null as string|null}};
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,account:null,sheets:[sheet]};
  await page.route(/\/api\/simple\/(?:state|whatsapp\/status)$/,route=>route.fulfill({json:{data:state}}));let calls=0;
  await page.route('**/api/simple/sheets/sheet-retry/writeback',route=>{calls++;sheet.writeback=calls===1?{pending:0,failed:1,error}:{pending:0,failed:0,error:null};return route.fulfill({json:{data:{attempted:1,remaining:calls===1?1:0,writeback:{status:calls===1?'ERROR':'SYNCED',error:calls===1?error:null}}}});});
  await login(page);await page.goto('/sheets');await expect(page.getByText('1 lead updating Google Sheet.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Update sheet now',exact:true}).click();
  await expect(page.locator('article').getByRole('alert')).toHaveText(error);await expect(page.getByText('1 sheet update failed.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Update sheet now',exact:true})).toBeEnabled();
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:'data/sheet-update-retry-mobile.png',fullPage:true});
  await page.getByRole('button',{name:'Update sheet now',exact:true}).click();await expect(page.getByRole('button',{name:'Update sheet now',exact:true})).toHaveCount(0);await expect(page.locator('article').getByRole('alert')).toHaveCount(0);expect(calls).toBe(2);
});

test('mobile stays simple and unauthenticated users must log in',async({page})=>{
  await page.setViewportSize({width:390,height:844});await login(page);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:'data/simple-dashboard-mobile.png',fullPage:true});
  await page.goto('/reports');await expect(page).toHaveURL(/dashboard/);
  await page.getByRole('button',{name:'Sign out'}).click();await expect(page).toHaveURL(/login/);
  expect((await page.request.get('/api/simple/state')).status()).toBe(401);
  await page.goto('/dashboard');await expect(page).toHaveURL(/login/);
});

test('short private feedback link saves immediately and reports the background sheet update',async({page})=>{
  const token='a'.repeat(22);
  const data={simple:true,employee:{name:'Employee One'},statuses:['New','Interested','Not Interested'],lead:{id:'feedback-lead',customerName:'Sample Customer',mobile:'+919876543210',project:'Plots',sheetName:'Plot enquiries',location:'Noida',questions:[{question:'What is your approximate budget?',answer:'50 lakh'}],status:'New',lastFeedback:null as string|null,writebackStatus:'SYNCED',version:2,updatedAt:new Date().toISOString()}};
  let submitted:any;let reads=0;
  await page.route(`**/api/feedback/${token}`,route=>{
    if(route.request().method()==='POST'){submitted=route.request().postDataJSON();data.lead.status=submitted.status;data.lead.lastFeedback=submitted.remarks;data.lead.version++;data.lead.writebackStatus='PENDING';return route.fulfill({json:{data:{message:'Feedback saved. Google Sheet update queued.'}}});}
    if(submitted&&++reads>=1)data.lead.writebackStatus='SYNCED';return route.fulfill({json:{data}});
  });
  await page.goto(`/f/${token}`);
  await expect(page.getByRole('heading',{name:'Sample Customer'})).toBeVisible();
  await expect(page.getByText('Attempt the call, then submit your feedback.',{exact:true})).toBeVisible();
  await expect(page.locator('.feedback-enquiry summary')).toHaveCount(0);
  expect(await page.locator('select option:not([disabled])').allTextContents()).toEqual([...FEEDBACK_STATUSES]);
  await expect(page.getByText('Sheet: Plot enquiries',{exact:true})).toHaveCount(0);
  await expect(page.locator('.feedback-question')).toHaveText('budget - 50 lakh');
  await expect(page.getByRole('combobox')).toHaveCount(1);await expect(page.locator('textarea')).toHaveCount(1);await expect(page.locator('input')).toHaveCount(0);
  await page.getByRole('combobox',{name:'Call result',exact:true}).selectOption('Interested');await page.getByLabel('Remark',{exact:true}).fill('Please arrange a site visit on Sunday.');
  await page.getByRole('button',{name:'Submit feedback'}).click();
  await expect(page.getByRole('status')).toContainText('Feedback submitted');
  await expect(page.getByRole('status')).toContainText('You can close this page.');
  await expect.poll(()=>reads,{timeout:10000}).toBeGreaterThan(0);
  expect(submitted).toEqual({status:'Interested',remarks:'Please arrange a site visit on Sunday.',version:2});
});

for(const width of [320,390,768,1440])test(`feedback page fits a ${width}px screen with long lead details`,async({page})=>{
  await page.setViewportSize({width,height:900});const token='m'.repeat(22);
  await page.route(`**/api/feedback/${token}`,route=>route.fulfill({json:{data:{employee:{name:'Aman Sharma, Senior Sales Representative'},lead:{id:'mobile-lead',customerName:'Ananya Singh with a very long customer name',mobile:'+919876543210',project:'Corbett Meadows Residential Community',location:'Greater Noida, Uttar Pradesh',sheetName:'New enquiries from our latest campaign',questions:[{question:'What is your primary purpose for buying a plot?',answer:'self-use'},{question:'What is your approximate budget?',answer:'₹1.03_cr_–_₹1.25_cr'},{question:'When would you be available for a site visit?',answer:'within_7_days'}],status:'Details Sent (Cold Client)',lastFeedback:null,writebackStatus:'SYNCED',version:0,updatedAt:'2026-10-25T10:00:00.000Z'}}}}));
  await page.goto(`/f/${token}`);await expect(page.getByText('Attempt the call, then submit your feedback.',{exact:true})).toBeVisible();
  await expect(page.locator('.feedback-question')).toHaveText(['purpose - self-use','budget - ₹1.03_cr_–_₹1.25_cr','available for a site visit - within_7_days']);
  for(const question of await page.locator('.feedback-question').all())await expect(question).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await expect(page.getByRole('link',{name:'Call +919876543210'})).toHaveAttribute('href','tel:+919876543210');
  const select=page.getByRole('combobox');expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({path:`data/feedback-${width}.png`,fullPage:true});
});

test('feedback remains saved when sheet polling loses the connection and subsequent saves use the new version',async({page})=>{
  const token='r'.repeat(22);let reads=0;const submissions:any[]=[];
  await page.route(`**/api/feedback/${token}`,route=>{
    if(route.request().method()==='POST'){
      const input=route.request().postDataJSON();submissions.push(input);
      return route.fulfill({json:{data:{lead:{status:input.status,lastFeedback:input.remarks,version:input.version+1,writebackStatus:'PENDING'}}}});
    }
    if(reads++)return route.abort('internetdisconnected');
    return route.fulfill({json:{data:{employee:{name:'Recipient'},lead:{id:'resilient-lead',customerName:'Customer',mobile:'+919876543210',project:'Meadows',status:'New',lastFeedback:null,writebackStatus:'SYNCED',version:0,updatedAt:'2026-10-25T10:00:00.000Z'}}}});
  });
  await page.goto(`/feedback/${token}`);
  await page.getByRole('combobox').selectOption('No Answer');await page.getByLabel('Remark',{exact:true}).fill('Call tomorrow.');await page.getByRole('button',{name:'Submit feedback'}).click();
  await expect(page.getByRole('status')).toContainText('Feedback submitted');
  await expect.poll(()=>reads,{timeout:10000}).toBeGreaterThan(1);
  await expect(page.getByRole('button',{name:'Submit feedback'})).toBeEnabled();
  await expect(page.getByRole('status')).toContainText('You can close this page.');
  await page.getByRole('combobox').selectOption('Followup (Hot Client)');await page.getByLabel('Remark',{exact:true}).fill('Customer called back. Follow up tomorrow.');await page.getByRole('button',{name:'Submit feedback'}).click();
  await expect.poll(()=>submissions.length).toBe(2);expect(submissions.map(s=>s.version)).toEqual([0,1]);
});

test('expired feedback links show an access error without an editable form',async({page})=>{
  const token='expired-private-link';
  await page.route(`**/api/feedback/${token}`,route=>route.fulfill({status:410,json:{error:{message:'This feedback link has expired or been revoked.'}}}));
  await page.goto(`/feedback/${token}`);await expect(page.locator('.feedback-card').getByRole('alert')).toContainText('expired or been revoked');await expect(page.getByRole('button',{name:'Submit feedback'})).toHaveCount(0);
});
