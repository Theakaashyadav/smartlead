import { test, expect, type Page } from '@playwright/test';

type Account={id:string;name:string;phone:string|null;status:string;qrCode:string|null;lastError:string|null};
type Contact={name:string;phone:string;kind?:'group'|'contact'};
type Recipient=Contact&{leadCount?:number};
type RecipientInput={senderId:string;recipients:Recipient[];executiveNotificationPhone:string|null;notificationPhone:string|null};

const firstContacts:Contact[]=[
  {name:'Sales Team A',phone:'120363111111111111@g.us',kind:'group'},
  {name:'A Executive',phone:'+919876543211'},
  {name:'A Owner',phone:'+919876543212'},
];
const secondContacts:Contact[]=[
  {name:'Branch Team B',phone:'120363222222222222@g.us',kind:'group'},
  {name:'B Executive',phone:'+919876543213'},
  {name:'B Owner',phone:'+919876543214'},
];

async function workspace(page:Page,options:{disconnectedFirst?:boolean;assignedFirst?:boolean}={}){
  const first:Account={id:'sales-account',name:'Sales account',phone:options.disconnectedFirst?null:'+919876543210',status:options.disconnectedFirst?'DISCONNECTED':'CONNECTED',qrCode:null,lastError:null};
  const second:Account={id:'branch-account',name:'Branch account',phone:'+919876543219',status:'CONNECTED',qrCode:null,lastError:null};
  const sheet={
    id:'multiple-account-sheet',name:'Account-specific leads',project:'Sales project',worksheetName:'Leads',sendFeedbackLink:false,
    enabled:!!options.assignedFirst,leadCount:4,lastSyncAt:null,lastSyncError:null,
    senderId:options.assignedFirst?first.id:null as string|null,sender:options.assignedFirst?first:null as Account|null,
    recipients:options.assignedFirst?[{...firstContacts[0],leadCount:1}]:[] as Recipient[],
    executiveNotificationPhone:null as string|null,notificationPhone:null as string|null,
    delivery:{submitted:0,queued:0,failed:0,error:null},
  };
  const state={user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'multiple-account-ui',name:'Multiple account workspace'},workerRunning:true,workerMessage:null,whatsappLoginMode:'qr' as const,account:first,accounts:[first,second],sheets:[sheet]};
  const requests={status:[] as string[],contacts:[] as string[],refresh:[] as string[],created:[] as {name:string}[],connect:[] as {accountId:string}[],disconnect:[] as {accountId:string}[],recipients:[] as RecipientInput[]};
  const connection=(account:Account|null)=>({account,accounts:state.accounts,workerRunning:true,workerMessage:null,whatsappLoginMode:'qr'});

  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:state}}));
  await page.route(/\/api\/simple\/whatsapp\/status(?:\?.*)?$/,route=>{
    const accountId=new URL(route.request().url()).searchParams.get('accountId')||first.id;
    requests.status.push(accountId);
    return route.fulfill({json:{data:connection(state.accounts.find(account=>account.id===accountId)||null)}});
  });
  await page.route('**/api/simple/whatsapp/accounts',route=>{
    const input=route.request().postDataJSON() as {name:string};requests.created.push(input);
    const account:Account={id:'new-account',name:input.name,phone:null,status:'DISCONNECTED',qrCode:null,lastError:null};
    state.accounts.push(account);
    return route.fulfill({json:{data:connection(account)}});
  });
  for(const command of ['connect','disconnect'] as const)await page.route(`**/api/simple/whatsapp/${command}`,route=>{
    const input=route.request().postDataJSON() as {accountId:string};requests[command].push(input);
    const account=state.accounts.find(account=>account.id===input?.accountId);
    if(!account)return route.fulfill({status:404,json:{error:{message:'Account not found'}}});
    Object.assign(account,{status:command==='connect'?'CONNECTED':'DISCONNECTED',phone:command==='connect'?account.phone||'+919876543218':null,qrCode:null});
    return route.fulfill({json:{data:{...connection(account),[command==='connect'?'connecting':'disconnecting']:true}}});
  });
  await page.route(/\/api\/simple\/contacts(?:\?.*)?$/,route=>{
    const accountId=new URL(route.request().url()).searchParams.get('accountId')||'';requests.contacts.push(accountId);
    const contacts=accountId===first.id?firstContacts:accountId===second.id?secondContacts:[];
    return route.fulfill({json:{data:{contacts,updatedAt:new Date().toISOString()}}});
  });
  await page.route('**/api/simple/contacts/refresh',route=>{
    requests.refresh.push((route.request().postDataJSON() as {accountId?:string}|null)?.accountId||'');
    return route.fulfill({json:{data:{refreshing:true}}});
  });
  await page.route('**/api/simple/sheets/multiple-account-sheet/recipients',route=>{
    const input=route.request().postDataJSON() as RecipientInput;requests.recipients.push(input);
    Object.assign(sheet,input,{sender:state.accounts.find(account=>account.id===input.senderId)||null,enabled:true});
    return route.fulfill({json:{data:{started:true}}});
  });
  const login=await page.request.post('/api/auth/login',{data:{phone:'9876543210',pin:'2468'}});
  expect(login.ok()).toBe(true);
  return {first,second,sheet,state,requests};
}

test('adds an account and scopes switching, connect, and logout to that account',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const f=await workspace(page);await page.goto('/whatsapp');
  await page.getByRole('button',{name:'Add WhatsApp account',exact:true}).click();
  await page.getByLabel('Account name',{exact:true}).fill('Support account');
  await page.getByRole('button',{name:'Add account',exact:true}).click();
  const support=page.getByRole('button',{name:/Support account/});
  await expect(support).toHaveAttribute('aria-pressed','true');
  expect(f.requests.created).toEqual([{name:'Support account'}]);
  await page.getByRole('button',{name:'Connect WhatsApp',exact:true}).click();
  await expect(support.getByText('connected',{exact:true})).toBeVisible();
  expect(f.requests.connect).toEqual([{accountId:'new-account'}]);

  const sales=page.getByRole('button',{name:/Sales account/}),branch=page.getByRole('button',{name:/Branch account/});
  await sales.click();await expect(sales).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('region',{name:/Connection for Sales account/})).toBeVisible();
  await branch.click();await expect(branch).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Log out of WhatsApp',exact:true}).click();
  await expect(branch.getByText('disconnected',{exact:true})).toBeVisible();
  expect(f.requests.disconnect).toEqual([{accountId:f.second.id}]);
  await expect(sales.getByText('connected',{exact:true})).toBeVisible();
  await expect(support.getByText('connected',{exact:true})).toBeVisible();
  expect(f.requests.status).toContain(f.first.id);expect(f.requests.status).toContain(f.second.id);expect(f.requests.status).toContain('new-account');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('multiple-whatsapp-mobile.png'),fullPage:true});
});

test('changing a sheet account replaces contacts and clears previous lead and notification choices',async({page})=>{
  const f=await workspace(page);await page.goto('/sheets');
  await page.getByRole('button',{name:'Choose recipients',exact:true}).click();
  const account=page.getByRole('combobox',{name:'WhatsApp account for this sheet',exact:true});
  await expect(account).toHaveValue('');
  await account.selectOption(f.first.id);
  await page.getByRole('checkbox',{name:/Sales Team A/}).check();
  await page.getByRole('button',{name:'Next: executive notifications',exact:true}).click();
  await page.getByRole('radio',{name:/A Executive/}).check();
  await page.getByRole('button',{name:'Next: your notifications',exact:true}).click();
  await page.getByRole('radio',{name:/A Owner/}).check();
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await account.selectOption(f.second.id);
  await expect(page.getByRole('checkbox',{name:/Sales Team A/})).toHaveCount(0);
  const branch=page.getByRole('checkbox',{name:/Branch Team B/});
  await expect(branch).not.toBeChecked();await branch.check();
  await page.screenshot({path:test.info().outputPath('sheet-account-and-recipients.png'),fullPage:true});
  await page.getByRole('button',{name:'Next: executive notifications',exact:true}).click();
  await expect(page.getByLabel('Executive notification WhatsApp number',{exact:true})).toHaveValue('');
  await expect(page.getByRole('radio',{name:/A Executive/})).toHaveCount(0);
  await page.getByRole('radio',{name:/B Executive/}).check();
  await page.getByRole('button',{name:'Next: your notifications',exact:true}).click();
  await expect(page.getByLabel('Your notification WhatsApp number',{exact:true})).toHaveValue('');
  await page.getByRole('radio',{name:/B Owner/}).check();
  await page.getByRole('button',{name:'Save & start sending',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(f.requests.recipients).toEqual([{senderId:f.second.id,recipients:[{name:secondContacts[0].name,phone:secondContacts[0].phone,leadCount:1}],executiveNotificationPhone:secondContacts[1].phone,notificationPhone:secondContacts[2].phone}]);
  await expect(page.locator('.simple-sheet-account')).toContainText('Branch account');
  expect(f.requests.contacts).toContain(f.first.id);expect(f.requests.contacts).toContain(f.second.id);expect(f.requests.contacts).not.toContain('');
  expect(f.requests.refresh).toContain(f.first.id);expect(f.requests.refresh).toContain(f.second.id);expect(f.requests.refresh).not.toContain('');
  await page.getByRole('button',{name:'Change account',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'WhatsApp account for this sheet',exact:true})).toHaveValue(f.second.id);
  await expect(page.getByRole('checkbox',{name:/Branch Team B/})).toBeChecked();
});

test('a disconnected sheet account remains waiting while another account is connected',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const f=await workspace(page,{disconnectedFirst:true,assignedFirst:true});await page.goto('/sheets');
  const card=page.getByRole('article');
  await expect(card.getByText('Waiting for WhatsApp',{exact:true})).toBeVisible();
  await expect(card.getByText('Sending automatically',{exact:true})).toHaveCount(0);
  await expect(card.getByText('Disconnected · leads wait for this account to reconnect.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.getByRole('button',{name:'Change account',exact:true}).click();
  const account=page.getByRole('combobox',{name:'WhatsApp account for this sheet',exact:true});
  await expect(account).toHaveValue(f.first.id);
  await expect(page.getByRole('heading',{name:'Connect WhatsApp first',exact:true})).toBeVisible();
  expect(f.requests.contacts).toEqual([]);
  await account.selectOption(f.second.id);
  await expect(page.getByRole('checkbox',{name:/Branch Team B/})).toBeVisible();
  expect(f.requests.contacts.every(id=>id===f.second.id)).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test('test lead flow explicitly selects its account and uses only that account contacts',async({page})=>{
  const f=await workspace(page);let saved:any;
  await page.route('**/api/simple/test-flow',route=>{
    saved=route.request().postDataJSON();
    const stage={status:'SUBMITTED',providerMessageId:'test-receipt'};
    return route.fulfill({json:{data:{...saved,id:'multiple-account-flow',status:'COMPLETED',error:null,workerMessage:null,recipients:saved.recipients.map((person:Recipient)=>({...person,lead:stage,executive:stage,owner:stage})),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}}});
  });
  await page.goto('/dashboard');await page.getByRole('button',{name:'Test lead flow',exact:true}).click();
  await expect(page.getByRole('button',{name:'Continue',exact:true})).toBeDisabled();
  await page.getByRole('combobox',{name:'WhatsApp account for test',exact:true}).selectOption(f.second.id);
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:/Sales Team A/})).toHaveCount(0);
  await page.getByRole('checkbox',{name:/Branch Team B/}).check();
  await page.getByRole('button',{name:'Next: executive number',exact:true}).click();
  await page.getByRole('radio',{name:/B Executive/}).check();
  await page.getByRole('button',{name:'Next: your number',exact:true}).click();
  await page.getByRole('radio',{name:/B Owner/}).check();
  await page.getByRole('button',{name:'Send test lead',exact:true}).click();
  await expect(page.getByText('Test completed. The sample lead and both notifications were accepted by WhatsApp.',{exact:true})).toBeVisible();
  expect(saved).toMatchObject({senderId:f.second.id,recipients:[{name:secondContacts[0].name,phone:secondContacts[0].phone}],executiveNotificationPhone:secondContacts[1].phone,notificationPhone:secondContacts[2].phone});
  expect(f.requests.contacts.length).toBeGreaterThan(0);expect(f.requests.contacts.every(id=>id===f.second.id)).toBe(true);
  expect(f.requests.refresh).toContain(f.second.id);expect(f.requests.refresh).not.toContain(f.first.id);
});

test('an existing running test migrates only to the original account without sending again',async({page})=>{
  const f=await workspace(page);
  const requestId='9bcab25a-9d1c-4241-857a-55a82ccb8171',watchId='9405e495-5d4a-47ca-82f4-0058d2d33624';
  const legacyKey=`smartlead:test-flow:${f.state.organization.id}`;
  const now=new Date().toISOString();
  const run={id:watchId,senderId:f.first.id,status:'RUNNING',error:null,workerMessage:null,recipients:[{...firstContacts[0],lead:{status:'PROCESSING'},executive:{status:'WAITING'},owner:{status:'WAITING'}}],executiveNotificationPhone:firstContacts[1].phone,notificationPhone:firstContacts[2].phone,createdAt:now,updatedAt:now};
  const draft={requestId,step:'progress',recipients:[firstContacts[0]],executiveNotificationPhone:firstContacts[1].phone,notificationPhone:firstContacts[2].phone,run,watchId,savedAt:Date.now()};
  await page.addInitScript(({key,value})=>sessionStorage.setItem(key,JSON.stringify(value)),{key:legacyKey,value:draft});
  let reads=0,posts=0;
  await page.route(`**/api/simple/test-flow/${watchId}`,route=>{reads++;return route.fulfill({json:{data:run}});});
  await page.route('**/api/simple/test-flow',route=>{posts++;return route.fulfill({status:409,json:{error:{message:'An existing test must not be submitted again.'}}});});
  await page.goto('/dashboard');await page.getByRole('button',{name:'Test lead flow',exact:true}).click();
  await page.getByRole('combobox',{name:'WhatsApp account for test',exact:true}).selectOption(f.second.id);
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Who should receive the test lead?',exact:true})).toBeVisible();
  await expect(page.getByRole('checkbox',{name:/Branch Team B/})).not.toBeChecked();
  await expect(page.getByRole('button',{name:'Next: executive number',exact:true})).toBeDisabled();
  const unrelated=await page.evaluate(({legacy,account})=>({legacy:JSON.parse(sessionStorage.getItem(legacy)||'null'),account:JSON.parse(sessionStorage.getItem(account)||'null')}),{legacy:legacyKey,account:`${legacyKey}:${f.second.id}`});
  expect(unrelated.legacy).toMatchObject({requestId,watchId});
  expect(unrelated.account.watchId).toBeNull();expect(unrelated.account.requestId).not.toBe(requestId);
  expect(reads).toBe(0);expect(posts).toBe(0);

  await page.getByRole('button',{name:'Change WhatsApp account',exact:true}).click();
  await page.getByRole('combobox',{name:'WhatsApp account for test',exact:true}).selectOption(f.first.id);
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Test lead flow',exact:true})).toBeVisible();
  await expect(page.getByText('Sending the sample lead and notifications…',{exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'Test result for Sales Team A',exact:true})).toBeVisible();
  await expect.poll(()=>reads).toBeGreaterThan(0);
  const migrated=await page.evaluate(({legacy,account})=>({legacy:sessionStorage.getItem(legacy),account:JSON.parse(sessionStorage.getItem(account)||'null')}),{legacy:legacyKey,account:`${legacyKey}:${f.first.id}`});
  expect(migrated.legacy).toBeNull();expect(migrated.account).toMatchObject({requestId,watchId,step:'progress',run:{id:watchId,status:'RUNNING'}});
  await expect(page.getByRole('button',{name:'Send test lead',exact:true})).toHaveCount(0);
  expect(posts).toBe(0);
});
