/**
 * One Pro payment per tap (GPT review on Tec-Elite #61, round 1). Two quick taps used
 * to create two payment records (the BFF gives each its own idempotency key) and start
 * two Pi flows. The handler now refuses a second call synchronously, the button is
 * disabled while its own request runs, and a failed start frees it for a retry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { createElement } from 'react';

const pay = vi.hoisted(() => ({
  isHubNavigation:      vi.fn(() => false),
  redirectToHubPayment: vi.fn(),
  createPaymentRecord:  vi.fn(async () => 'pay-1' as string | null),
  createU2APayment:     vi.fn(async () => ({ status: 'completed', success: true, txid: 'tx-1' }) as unknown),
}));
vi.mock('@/lib/pi-payment', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...pay }));

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  pay.isHubNavigation.mockReturnValue(false);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, data: { subscription: { plan: 'FREE' } } }), { status: 200 })));
  (window as { Pi?: unknown }).Pi = {};
  (window as { __TEC_PI_READY?: boolean }).__TEC_PI_READY = true;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as { Pi?: unknown }).Pi;
  delete (window as { __TEC_PI_READY?: boolean }).__TEC_PI_READY;
});

async function mount() {
  const { default: Pro } = await import('@/app/app/components/NbfPro');
  render(createElement(Pro));
  await flush();
  return screen.getByRole('button', { name: 'Subscribe with Pi' }) as HTMLButtonElement;
}

describe('NbfPro: one payment per tap', () => {
  it('two immediate taps start ONE payment, and the button is disabled meanwhile', async () => {
    let finish: (v: unknown) => void = () => {};
    pay.createU2APayment.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const btn = await mount();
    fireEvent.click(btn);
    fireEvent.click(btn);
    await flush();
    expect(pay.createPaymentRecord).toHaveBeenCalledTimes(1);
    expect(pay.createU2APayment).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    // A completed Pi payment is PaymentResult status 'completed'; the test now checks
    // that it is reported as one, not only that the button came back.
    await act(async () => { finish({ status: 'completed', success: true, txid: 'tx-1' }); });
    await flush();
    expect(screen.getByText(/Subscribed — txid tx-1/)).toBeTruthy();
    expect(btn.disabled).toBe(false);
  });

  it('two taps inside one render (before the button can disable) still start ONE payment', async () => {
    pay.createU2APayment.mockImplementationOnce(() => new Promise(() => {}));
    const btn = await mount();
    await act(async () => { btn.click(); btn.click(); });
    await flush();
    expect(pay.createPaymentRecord).toHaveBeenCalledTimes(1);
    expect(pay.createU2APayment).toHaveBeenCalledTimes(1);
  });

  it('a failed start frees the button for a retry', async () => {
    pay.createPaymentRecord.mockResolvedValueOnce(null);
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await flush();
    expect(pay.createPaymentRecord).toHaveBeenCalledTimes(2);
  });
});

describe('NbfPro: success means a completed payment', () => {
  it('a result that says success but is not status completed is not shown as Subscribed', async () => {
    pay.createU2APayment.mockResolvedValueOnce({ success: true, txid: 'tx-1' });
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expect(screen.queryByText(/Subscribed/)).toBeNull();
    expect(screen.getByText(/❌/)).toBeTruthy();
  });

  it('a cancelled payment says so, and is not an error', async () => {
    pay.createU2APayment.mockResolvedValueOnce({ status: 'cancelled', success: false });
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expect(screen.getByText('Payment cancelled.')).toBeTruthy();
  });
});

/**
 * Mode 1 (ADR-007, C-76): when this tab's Pi session is the Hub's, or there is no Pi SDK
 * here, the Subscribe button hands the payment to the Hub and touches nothing else. No
 * payment record is created here (the Hub creates its own), and Pi is never called.
 */
describe('NbfPro: Hub mode hands the payment to the Hub', () => {
  const HUB_PARAMS = { amount: 25, itemId: 'nbf_pro_monthly', memo: 'NBF Pro (monthly)' };

  function expectHubOnly(times = 1) {
    expect(pay.redirectToHubPayment).toHaveBeenCalledTimes(times);
    expect(pay.redirectToHubPayment).toHaveBeenCalledWith(HUB_PARAMS);
    expect(pay.createPaymentRecord).not.toHaveBeenCalled();
    expect(pay.createU2APayment).not.toHaveBeenCalled();
  }

  it('a Hub entry → the Hub payment, with this plan\'s amount, item and memo; no record, no Pi', async () => {
    pay.isHubNavigation.mockReturnValue(true);
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expectHubOnly();
  });

  it('a foreign Pi session (the Hub owns this tab\'s Pi) → the Hub payment', async () => {
    (window as { __TEC_PI_FOREIGN_SESSION?: boolean }).__TEC_PI_FOREIGN_SESSION = true;
    try {
      const btn = await mount();
      fireEvent.click(btn);
      await flush();
      expectHubOnly();
    } finally {
      delete (window as { __TEC_PI_FOREIGN_SESSION?: boolean }).__TEC_PI_FOREIGN_SESSION;
    }
  });

  it('no Pi SDK in this tab → the Hub payment', async () => {
    delete (window as { Pi?: unknown }).Pi;
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expectHubOnly();
  });

  it('Pi not ready yet → the Hub payment, never a Pi call', async () => {
    delete (window as { __TEC_PI_READY?: boolean }).__TEC_PI_READY;
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expectHubOnly();
  });

  it('a Hub entry leaves the button usable: going to the Hub is not an in-flight payment here', async () => {
    pay.isHubNavigation.mockReturnValue(true);
    const btn = await mount();
    fireEvent.click(btn);
    await flush();
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await flush();
    expectHubOnly(2);
  });
});
