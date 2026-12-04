import { test, expect, type Page, type Route } from '@playwright/test';

const qrCode='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQYQAAAAASUVORK5CYII=';

function workspace(mode:'qr'|'browser'|'background'){
  return {user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,whatsappLoginMode:mode,account:{id:'web',status:'DISCONNECTED',phone:null as string|null,qrCode:null as string|null,lastError:null as string|null},sheets:[]};
}

async function openWhatsApp(page:Page,state:Omit<ReturnType<typeof workspace>,'account'>&{account:ReturnType<typeof workspace>['account']|null},statusHandler?:(route:Route)=>void|Promise<void>){
  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:state}}));
  await page.route('**/api/simple/whatsapp/status',statusHandler||((route:Route)=>route.fulfill({json:{data:state}})));
  const login=await page.request.post('/api/auth/login',{data:{phone:'9876543210',pin:'2468'}});
  expect(login.ok()).toBe(true);
  await page.goto('/whatsapp');
  await expect(page.getByRole('heading',{name:'Your WhatsApp',exact:true})).toBeVisible();
}

for(const mode of ['qr','browser'] as const){
  const connectName=mode==='qr'?'Connect WhatsApp':'Open WhatsApp Web';

  test(`${mode} login keeps WhatsApp logout available during connection and worker outages`,async({page})=>{
    const state=workspace(mode);await openWhatsApp(page,state);
    for(const status of ['CONNECTING','WAITING_LOGIN','WAITING_QR','ERROR','CONNECTED','DISCONNECTED']){
      state.account.status=status;state.account.qrCode=status==='WAITING_QR'?qrCode:null;
      await page.reload();
      await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeEnabled();
    }
    state.workerRunning=false;state.account.status='CONNECTING';await page.reload();
    await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeEnabled();
  });

  test(`${mode} login can log out while the connect request is stalled and then link again`,async({page})=>{
    const state=workspace(mode);let connections=0;let logouts=0;let releaseConnect!:()=>void;
    const stalledConnect=new Promise<void>(resolve=>{releaseConnect=resolve;});
    await page.route('**/api/simple/whatsapp/connect',async route=>{
      connections++;
      if(connections===1){await stalledConnect;await route.fulfill({json:{data:{connecting:true}}}).catch(()=>{});return;}
      state.account.status='CONNECTED';state.account.phone='+919876543210';
      await route.fulfill({json:{data:{connecting:true}}});
    });
    await page.route('**/api/simple/whatsapp/disconnect',route=>{
      logouts++;state.account.status='DISCONNECTED';state.account.qrCode=null;
      return route.fulfill({json:{data:{disconnecting:true}}});
    });
    try{
      await openWhatsApp(page,state);
      const connect=page.getByRole('button',{name:connectName,exact:true});await connect.click();
      await expect.poll(()=>connections).toBe(1);await expect(connect).toBeDisabled();
      const logout=page.getByRole('button',{name:'Log out of WhatsApp',exact:true});await expect(logout).toBeEnabled();await logout.click();
      await expect.poll(()=>logouts).toBe(1);await expect(connect).toBeEnabled();
      await connect.click();await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toBeVisible();
      await expect(page.locator('.simple-main').getByRole('alert')).toHaveCount(0);
      expect(connections).toBe(2);expect(logouts).toBe(1);
    }finally{releaseConnect();}
  });

  test(`${mode} login waits for a queued offline logout to finish before allowing relink`,async({page})=>{
    const state=workspace(mode);state.account.status='CONNECTING';state.workerRunning=false;
    await page.route('**/api/simple/whatsapp/disconnect',route=>{
      state.account.status='DISCONNECTING';
      return route.fulfill({json:{data:{disconnecting:true}}});
    });
    await openWhatsApp(page,state);await page.getByRole('button',{name:'Log out of WhatsApp',exact:true}).click();
    await expect(page.getByText('Logout is queued. Waiting for the WhatsApp connection service to restart.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Logging out of WhatsApp…',exact:true})).toBeDisabled();
    const connect=page.getByRole('button',{name:connectName,exact:true});await expect(connect).toBeDisabled();
    state.workerRunning=true;state.account.status='DISCONNECTED';
    await expect(connect).toBeEnabled({timeout:10000});
    await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeEnabled();
  });
}

test('first WhatsApp connection can be logged out before an account appears',async({page})=>{
  const state={...workspace('qr'),account:null};let connections=0;let logouts=0;let releaseConnect!:()=>void;
  const stalledConnect=new Promise<void>(resolve=>{releaseConnect=resolve;});
  await page.route('**/api/simple/whatsapp/connect',async route=>{
    connections++;await stalledConnect;await route.fulfill({json:{data:{connecting:true}}}).catch(()=>{});
  });
  await page.route('**/api/simple/whatsapp/disconnect',route=>{
    logouts++;return route.fulfill({json:{data:{disconnecting:true}}});
  });
  try{
    await openWhatsApp(page,state);const connect=page.getByRole('button',{name:'Connect WhatsApp',exact:true});await connect.click();
    await expect.poll(()=>connections).toBe(1);await expect(connect).toBeDisabled();
    await expect(page.getByText('Requesting a fresh WhatsApp QR code…',{exact:true})).toBeVisible();
    const logout=page.getByRole('button',{name:'Log out of WhatsApp',exact:true});await expect(logout).toBeEnabled();await logout.click();
    await expect.poll(()=>logouts).toBe(1);await expect(connect).toBeEnabled();
    await expect(page.locator('.simple-main').getByRole('alert')).toHaveCount(0);
  }finally{releaseConnect();}
});

test('logout clears the old QR immediately and reconnect displays a fresh QR without loading sheets again',async({page})=>{
  const state=workspace('qr');state.account.status='WAITING_QR';state.account.qrCode=qrCode;
  const freshQRCode=qrCode+'#fresh';let workspaceReads=0;let releaseLogout!:()=>void;
  const logoutAcknowledged=new Promise<void>(resolve=>{releaseLogout=resolve;});
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/simple/state')workspaceReads++;});
  await page.route('**/api/simple/whatsapp/disconnect',async route=>{
    await logoutAcknowledged;state.account={...state.account,status:'DISCONNECTING',phone:null,qrCode:null};
    await route.fulfill({json:{data:{...state,disconnecting:true}}});
    setTimeout(()=>{state.account.status='DISCONNECTED';},100);
  });
  await page.route('**/api/simple/whatsapp/connect',async route=>{
    state.account.status='CONNECTING';await route.fulfill({json:{data:{...state,connecting:true}}});
    setTimeout(()=>{state.account.status='WAITING_QR';state.account.qrCode=freshQRCode;},100);
  });
  try{
    await openWhatsApp(page,state);const qr=page.getByRole('img',{name:/Scan this QR code/});await expect(qr).toHaveAttribute('src',qrCode);const initialWorkspaceReads=workspaceReads;
    await page.getByRole('button',{name:'Log out of WhatsApp',exact:true}).click();
    await expect(qr).toHaveCount(0);await expect(page.getByRole('button',{name:'Logging out of WhatsApp…',exact:true})).toBeDisabled();
    releaseLogout();const connect=page.getByRole('button',{name:'Connect WhatsApp',exact:true});
    await expect(connect).toBeEnabled({timeout:2500});await connect.click();
    await expect(qr).toHaveAttribute('src',freshQRCode,{timeout:2500});
    expect(workspaceReads).toBe(initialWorkspaceReads);
  }finally{releaseLogout();}
});

test('focused status polls do not overlap and a retired response cannot restore the logged-out account',async({page})=>{
  const state=workspace('qr');state.account.status='WAITING_QR';state.account.phone='+919876543210';state.account.qrCode=qrCode;
  const retired=structuredClone(state);const freshQRCode=qrCode+'#new-session';let statusReads=0;let releaseStatus!:()=>void;let retiredFinished!:()=>void;
  retired.account.status='CONNECTED';retired.account.qrCode=null;
  const blockedStatus=new Promise<void>(resolve=>{releaseStatus=resolve;});const retiredResponse=new Promise<void>(resolve=>{retiredFinished=resolve;});
  await page.route('**/api/simple/whatsapp/disconnect',route=>{
    state.account={...state.account,status:'DISCONNECTED',phone:null,qrCode:null};
    return route.fulfill({json:{data:{...state,disconnecting:true}}});
  });
  await page.route('**/api/simple/whatsapp/connect',route=>{
    state.account={...state.account,status:'WAITING_QR',phone:null,qrCode:freshQRCode};
    return route.fulfill({json:{data:{...state,connecting:true}}});
  });
  try{
    await openWhatsApp(page,state,async route=>{
      statusReads++;
      if(statusReads===1){await blockedStatus;await route.fulfill({json:{data:retired}}).catch(()=>{});retiredFinished();return;}
      await route.fulfill({json:{data:state}});
    });
    await expect.poll(()=>statusReads).toBe(1);await page.waitForTimeout(1700);expect(statusReads).toBe(1);
    await page.getByRole('button',{name:'Log out of WhatsApp',exact:true}).click();
    await expect(page.getByText('+919876543210',{exact:true})).toHaveCount(0);
    const connect=page.getByRole('button',{name:'Connect WhatsApp',exact:true});await expect(connect).toBeEnabled({timeout:2500});await connect.click();
    const qr=page.getByRole('img',{name:/Scan this QR code/});await expect(qr).toHaveAttribute('src',freshQRCode,{timeout:2500});
    releaseStatus();await retiredResponse;
    await expect(qr).toHaveAttribute('src',freshQRCode);await expect(page.getByText('+919876543210',{exact:true})).toHaveCount(0);
    const readsAfterReset=statusReads;
    await expect.poll(()=>statusReads,{timeout:2000}).toBeGreaterThan(readsAfterReset);
    await page.waitForTimeout(1800);
    expect(statusReads-readsAfterReset).toBeLessThanOrEqual(4);
  }finally{releaseStatus();}
});

for(const readyStatus of ['WAITING_QR','CONNECTED'] as const){
  test(`authoritative ${readyStatus} is shown while the connect response is stalled and logout stays usable`,async({page})=>{
    const state=workspace('qr');let connections=0;let releaseConnect!:()=>void;
    const stalledConnect=new Promise<void>(resolve=>{releaseConnect=resolve;});
    await page.route('**/api/simple/whatsapp/connect',async route=>{
      connections++;state.account.status='CONNECTING';
      if(connections===1){await stalledConnect;await route.fulfill({json:{data:{connecting:true}}}).catch(()=>{});return;}
      state.account.status='CONNECTED';state.account.phone='+919876543210';await route.fulfill({json:{data:{...state,connecting:true}}});
    });
    await page.route('**/api/simple/whatsapp/disconnect',route=>{
      state.account={...state.account,status:'DISCONNECTED',phone:null,qrCode:null};return route.fulfill({json:{data:{...state,disconnecting:true}}});
    });
    try{
      await openWhatsApp(page,state);await page.getByRole('button',{name:'Connect WhatsApp',exact:true}).click();
      await expect.poll(()=>connections).toBe(1);
      state.account={...state.account,status:readyStatus,qrCode:readyStatus==='WAITING_QR'?qrCode:null,phone:readyStatus==='CONNECTED'?'+919876543210':null};
      if(readyStatus==='WAITING_QR')await expect(page.getByRole('img',{name:/Scan this QR code/})).toHaveAttribute('src',qrCode,{timeout:2500});
      else await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toBeVisible({timeout:2500});
      await expect(page.locator('.simple-main').getByRole('alert')).toHaveCount(0);
      await page.getByRole('button',{name:'Log out of WhatsApp',exact:true}).click();
      const connect=page.getByRole('button',{name:'Connect WhatsApp',exact:true});await expect(connect).toBeEnabled({timeout:2500});await connect.click();
      await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toBeVisible();expect(connections).toBe(2);
    }finally{releaseConnect();}
  });
}

test('a stalled status request times out visibly and focused polling recovers',async({page})=>{
  await page.clock.install();const state=workspace('qr');state.account.status='CONNECTING';let reads=0;let releaseStatus!:()=>void;
  const blocked=new Promise<void>(resolve=>{releaseStatus=resolve;});
  try{
    await openWhatsApp(page,state,async route=>{
      reads++;
      if(reads===1){await blocked;await route.fulfill({json:{data:state}}).catch(()=>{});return;}
      await route.fulfill({json:{data:state}});
    });
    await expect.poll(()=>reads).toBe(1);await page.clock.runFor(10001);
    await expect(page.locator('.simple-main').getByRole('alert')).toContainText('WhatsApp status took too long to respond. Checking again automatically.');
    state.account.status='WAITING_QR';state.account.qrCode=qrCode;
    await page.clock.runFor(750);await expect.poll(()=>reads).toBeGreaterThan(1);
    await expect(page.getByRole('img',{name:/Scan this QR code/})).toHaveAttribute('src',qrCode);
    await expect(page.locator('.simple-main').getByRole('alert')).toHaveCount(0);
  }finally{releaseStatus();}
});

test('an unanswered connect command times out without sending another command and can be logged out',async({page})=>{
  await page.clock.install();const state=workspace('qr');let connections=0;let releaseConnect!:()=>void;
  const blocked=new Promise<void>(resolve=>{releaseConnect=resolve;});
  await page.route('**/api/simple/whatsapp/connect',async route=>{
    connections++;state.account.status='CONNECTING';await blocked;await route.fulfill({json:{data:{...state,connecting:true}}}).catch(()=>{});
  });
  await page.route('**/api/simple/whatsapp/disconnect',route=>{
    state.account.status='DISCONNECTED';return route.fulfill({json:{data:{...state,disconnecting:true}}});
  });
  try{
    await openWhatsApp(page,state);await page.getByRole('button',{name:'Connect WhatsApp',exact:true}).click();
    await expect.poll(()=>connections).toBe(1);await page.clock.runFor(15001);
    await expect(page.locator('.simple-main').getByRole('alert')).toContainText('WhatsApp did not confirm the request in time.');
    expect(connections).toBe(1);const logout=page.getByRole('button',{name:'Log out of WhatsApp',exact:true});await expect(logout).toBeEnabled();await logout.click();
    await expect(page.getByRole('button',{name:'Connect WhatsApp',exact:true})).toBeEnabled();
  }finally{releaseConnect();}
});

test('a confirmed socket QR scan shows login progress until the account is actually connected',async({page})=>{
  const state=workspace('qr');state.account.status='WAITING_QR';state.account.qrCode=qrCode;
  await openWhatsApp(page,state);const qr=page.getByRole('img',{name:/Scan this QR code/});await expect(qr).toBeVisible();
  state.account.status='WAITING_LOGIN';state.account.qrCode=null;
  await expect(page.getByText('QR scanned. Finishing WhatsApp login…',{exact:true})).toBeVisible({timeout:2500});
  await expect(qr).toHaveCount(0);await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Finishing login',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeEnabled();
  state.account.status='CONNECTED';state.account.phone='+919876543210';
  await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toBeVisible({timeout:2500});
  await expect(page.locator('.simple-whatsapp-panel').getByText('+919876543210',{exact:true})).toBeVisible();await expect(page.getByText('QR scanned. Finishing WhatsApp login…',{exact:true})).toHaveCount(0);
});

for(const mode of ['background','browser'] as const){
  test(`${mode} login waiting for a phone scan does not claim the QR was scanned`,async({page})=>{
    const state=workspace(mode);state.account.status='WAITING_LOGIN';await openWhatsApp(page,state);
    await expect(page.getByText('QR scanned. Finishing WhatsApp login…',{exact:true})).toHaveCount(0);
    await expect(page.getByRole('heading',{name:'WhatsApp connected',exact:true})).toHaveCount(0);
    if(mode==='background')await expect(page.getByText('Connecting to WhatsApp…',{exact:true})).toBeVisible();
    else await expect(page.getByText('WhatsApp Web is open. Scan the QR code shown in that window.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Log out of WhatsApp',exact:true})).toBeEnabled();
  });
}
