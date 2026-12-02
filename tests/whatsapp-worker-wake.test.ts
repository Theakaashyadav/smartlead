import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForWhatsAppCommand, wakeWhatsAppWorker, whatsappCommandVersion } from '@/lib/whatsapp-worker-wake';

afterEach(()=>vi.useRealTimers());
describe('WhatsApp control commands',()=>{
  it('wakes both control loops without waiting for their polling timers',async()=>{
    vi.useFakeTimers();const controller=new AbortController(),version=whatsappCommandVersion();
    const connect=waitForWhatsAppCommand(version,500,controller.signal);
    const disconnect=waitForWhatsAppCommand(version,500,controller.signal);
    wakeWhatsAppWorker();await Promise.all([connect,disconnect]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not miss a command arriving while the worker was processing its last job',async()=>{
    vi.useFakeTimers();const version=whatsappCommandVersion();wakeWhatsAppWorker();
    await waitForWhatsAppCommand(version,500,new AbortController().signal);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('cleans up waiting controls on shutdown and still polls separate-worker jobs',async()=>{
    vi.useFakeTimers();const controller=new AbortController();
    const waiting=waitForWhatsAppCommand(whatsappCommandVersion(),500,controller.signal);controller.abort();await waiting;
    expect(vi.getTimerCount()).toBe(0);
    const fallback=waitForWhatsAppCommand(whatsappCommandVersion(),500,new AbortController().signal);
    await vi.advanceTimersByTimeAsync(500);await fallback;expect(vi.getTimerCount()).toBe(0);
  });
});
