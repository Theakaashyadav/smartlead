import { test, expect, type Page } from '@playwright/test';

const qrCode='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQYQAAAAASUVORK5CYII=';

function workspace(mode:'qr'|'browser'){
  return {user:{name:'Admin',email:'admin@smartlead.demo'},organization:{id:'legacy',name:'Test Organisation'},workerRunning:true,whatsappLoginMode:mode,account:{id:'web',status:'DISCONNECTED',phone:null as string|null,qrCode:null as string|null,lastError:null as string|null},sheets:[]};
}

async function openWhatsApp(page:Page,state:Omit<ReturnType<typeof workspace>,'account'>&{account:ReturnType<typeof workspace>['account']|null}){
  await page.route('**/api/simple/state',route=>route.fulfill({json:{data:state}}));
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
    await expect(page.getByText('Connecting to WhatsApp…',{exact:true})).toBeVisible();
    const logout=page.getByRole('button',{name:'Log out of WhatsApp',exact:true});await expect(logout).toBeEnabled();await logout.click();
    await expect.poll(()=>logouts).toBe(1);await expect(connect).toBeEnabled();
    await expect(page.locator('.simple-main').getByRole('alert')).toHaveCount(0);
  }finally{releaseConnect();}
});
