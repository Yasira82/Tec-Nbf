'use client';

// The Pi session for this origin — authenticated ONCE, reused by every caller.
//
// Why this file exists
// --------------------
// `createU2APayment` used to call `Pi.authenticate(...)` unconditionally, on
// every Pay tap. That put the entire Pi handshake AFTER the tap, so the button
// held the user for however long the handshake took.
//
// Normally that is fast. It is NOT fast right after a payment in the Hub: Pi
// Browser is then inside the Hub's Pi app, and the next authenticate here has
// to switch the Pi app context first. Same code, same tap, a much longer wait —
// which is exactly the "I pay in the Hub, come back, and the app payment hangs"
// sequence.
//
// The handshake cannot be made faster; it can be made to happen at a moment
// that costs the user nothing. So it runs on PAGE LOAD (see PiWarmup) while the
// user is still reading the screen, and the tap reuses the result. The wait did
// not get shorter — it moved off the tap.
//
// Two rules this enforces, both learned the hard way:
//   1. Never two concurrent `Pi.authenticate` calls. Pi Browser answers neither
//      reliably; the loser dies silently on its own timer. Every caller here —
//      login and payment — goes through the same single-flight promise.
//   2. Never authenticate in a Hub-owned session (ADR-007). It never answers.

import { PiRuntime } from './PiRuntime';
import { writeTrace, SIGNIN_TRACE } from '@/lib/pioneer/arrival-trace';

const getCookie = (name: string): string =>
  typeof document === 'undefined' ? '' :
  document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1] ?? '';

/**
 * Default incomplete-payment handler. It must live here, not at the payment
 * call site: once the warm-up owns the authenticate, the handler passed to Pi
 * is this one for the whole page — an unfinished payment has to be resolvable
 * even when nobody has tapped Pay yet.
 */
/**
 * Say something when Pi reports an unfinished payment.
 *
 * Pi refuses to open a new payment while the user has one still open, and it
 * announces that through this callback DURING the handshake — which is exactly
 * the moment the screen is sitting on "Signing in to Pi…". Until now the whole
 * exchange was silent: whether Pi found one at all, and whether clearing it
 * worked, were both invisible. A stuck payment and an unreachable Pi produce
 * the identical blank wait, and they need opposite responses.
 *
 * Set by the payment flow for the duration of a tap; null the rest of the time
 * (the page-load warm-up has no screen to talk to).
 */
let notify: ((message: string) => void) | null = null;
export const setPiNotice = (fn: ((message: string) => void) | null): void => { notify = fn; };

const resolveIncomplete = async (incomplete: unknown): Promise<void> => {
  const pid = (incomplete as { identifier?: string } | null)?.identifier;
  if (!pid) return;
  notify?.(`Pi found an unfinished payment (${pid.slice(0, 8)}…) — clearing it…`);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-csrf-token': getCookie('tec_csrf'),
  };
  const token = getCookie('tec_access_token');
  if (token) headers['Authorization'] = `Bearer ${token}`;
  try {
    const res = await fetch('/api/bff/payment/resolve-incomplete', {
      method: 'POST', credentials: 'include', headers,
      body: JSON.stringify({ pi_payment_id: pid }),
    });
    // Still best-effort — it must never fail the payment — but no longer silent.
    // An unfinished payment that cannot be cleared blocks every future payment,
    // so it is the one thing the user most needs told.
    notify?.(res.ok
      ? 'Unfinished payment cleared — tap Renew again.'
      : `Could not clear the unfinished payment (HTTP ${res.status}). Pi will keep refusing new payments until it clears.`);
  } catch (err) {
    notify?.(`Could not clear the unfinished payment: ${err instanceof Error ? err.message : String(err)}`);
  }
};

let authenticated = false;
let inFlight: Promise<boolean> | null = null;
// Pi answered a handshake in THIS app (F3, tec-template-base #47). What Pi itself
// counts for a `.pi` domain is a KYC'd Pioneer who signed in with Pi in the app —
// so this, not a page load, is the moment a visit is a visit (ArrivalReport).
let signedInHere = false;
const signedInListeners = new Set<() => void>();
const announceSignedIn = (): void => {
  if (signedInHere) return;
  signedInHere = true;
  for (const fn of [...signedInListeners]) { try { fn(); } catch { /* ignore */ } }
};
let generation = 0;
// Pi's access token from the last handshake, in MEMORY only (ADR-001: never
// localStorage/sessionStorage). It is what lets this app sign itself in when it
// was opened without a TEC session — see self-sign-in.ts.
let piAccessToken: string | null = null;
// The Pi username from the last handshake, memory only — for lib/pi/counted-once.
let piUser: string | null = null;

/**
 * Why the last handshake did not succeed.
 *
 * `ensureAuth` returns a bare boolean, and it returns false for four unrelated
 * reasons: a Hub-owned session, no SDK, the circuit breaker being OPEN, and Pi
 * itself rejecting. The catch below used to be `.catch(() => false)`, which
 * threw away the ONE sentence that distinguishes them — so every one of the
 * four reached the user as "Pi auth failed", the message that fits all of them
 * and helps with none.
 *
 * The breaker matters most here. After three failures it stops calling Pi for
 * 60 seconds and reports OPEN, so tapping again during that window returns a
 * failure that has nothing to do with the original cause and hides it.
 */
let lastError: string | null = null;

/** A Hub-owned session (ADR-007) — authenticating here would never answer. */
const isForeignSession = (): boolean =>
  typeof window !== 'undefined' &&
  (window as unknown as { __TEC_PI_FOREIGN_SESSION?: boolean }).__TEC_PI_FOREIGN_SESSION === true;

export const piSession = {
  /** True only while the SDK is still present — a marked session with no SDK is stale. */
  get isAuthenticated(): boolean {
    return authenticated && PiRuntime.isAvailable();
  },

  /** Pi's access token from the last successful handshake, or null. Memory only. */
  get accessToken(): string | null {
    return piAccessToken;
  },

  /** The Pi username from the last successful handshake, or null. Memory only. */
  get username(): string | null {
    return piUser;
  },

  /** True while a handshake is running (warm-up or tap). */
  get isAuthInFlight(): boolean {
    return inFlight !== null;
  },

  /**
   * Resolve to an authenticated Pi session, authenticating at most once.
   * A tap arriving mid-warm-up joins the SAME promise — it never starts a
   * second concurrent authenticate.
   */
  /**
   * `fresh`: do not join a handshake already in flight — start one inside THIS
   * call (a tap). For a tab opened through a signed handoff from the Hub: Pi
   * Browser does not answer the load-time warm-up there, so a tap that joined it
   * waited out the 90 s payment timeout with Pi silent — every grid-opened app,
   * while the same app opened from Pi's own list paid at once (owner, phone,
   * 2026-10-02). Ecommerce has always authenticated afresh at the tap, and paid
   * from the grid the same day. (tec-template-base #45)
   */
  ensureAuth(opts: { fresh?: boolean } = {}): Promise<boolean> {
    if (this.isAuthenticated) { lastError = null; return Promise.resolve(true); }
    // Each outcome is written for /pi-test (lib/pioneer/arrival-trace): when a
    // campaign mission stays unticked, the phone shows which step stopped.
    if (isForeignSession()) {
      writeTrace(SIGNIN_TRACE, { result: 'foreign-session' });
      lastError = 'this session belongs to the Hub (ADR-007) — pay from the Hub instead';
      return Promise.resolve(false);
    }
    if (!PiRuntime.isAvailable()) {
      writeTrace(SIGNIN_TRACE, { result: 'no-sdk' });
      lastError = 'the Pi SDK is not present on this page';
      return Promise.resolve(false);
    }

    if (!inFlight || opts.fresh) {
      // A superseded handshake (the warm-up a fresh tap stepped past) may still
      // settle later; only the CURRENT one may write the outcome.
      const gen = ++generation;
      const call: Promise<boolean> = PiRuntime
        .authenticate(['username', 'payments'], (p: unknown) => { void resolveIncomplete(p); })
        .then((result: unknown) => {
          // Only the CURRENT handshake writes the session (token, user, signed-in,
          // last error): a superseded warm-up that answers late must not overwrite
          // the tap's result, nor mark the page signed in after the tap failed.
          // Every current handshake replaces the token: an answer with no usable
          // token clears the old one, so a payment never carries a token from an
          // earlier sign-in (the payment service checks the payer with it,
          // Tec-core-backend #589). Same rule as tec-template-base #68.
          const current = gen === generation;
          if (current) {
            const t = (result as { accessToken?: unknown } | null)?.accessToken;
            piAccessToken = typeof t === 'string' && t ? t : null;
            const u = (result as { user?: { username?: unknown } } | null)?.user?.username;
            piUser = typeof u === 'string' && u ? u : null;
            authenticated = true;    // the current answer from Pi is a live session
            lastError     = null;
          }
          // The trace shows the CURRENT handshake's outcome for /pi-test: a superseded
          // warm-up that settles late must not overwrite it.
          if (current) writeTrace(SIGNIN_TRACE, { result: 'ok' });
          // Pi did answer a handshake in this app — the visit counts either way (F3).
          announceSignedIn();
          // A superseded handshake reports the session as it stands now.
          return current || authenticated;
        })
        .catch((err: unknown) => {
          if (gen !== generation) return false;
          writeTrace(SIGNIN_TRACE, { result: 'error', error: String((err as Error)?.message ?? err).slice(0, 200) });
          authenticated = false;
          piAccessToken = null;
          // Keep what Pi said. It is the only thing that separates "this app is
          // not registered for this host" from "the user declined" from "the
          // breaker is OPEN", and each wants a different fix.
          lastError = err instanceof Error ? err.message : String(err ?? 'unknown Pi error');
          return false;
        })
        .finally(() => { if (inFlight === call) inFlight = null; });
      inFlight = call;
    }
    return inFlight;
  },

  /** The reason the last `ensureAuth` failed, or null if it succeeded. */
  get lastAuthError(): string | null {
    return lastError;
  },

  /** True once Pi has answered a handshake in this app, this page. */
  get signedInHere(): boolean {
    return signedInHere;
  },

  /**
   * Call `fn` once this app has signed in with Pi — now, if it already has.
   * Returns the unsubscribe. A Hub-owned session (ADR-007) never signs in here,
   * so `fn` never runs there — which is exactly how Pi counts that visit.
   */
  onSignedIn(fn: () => void): () => void {
    if (signedInHere) { fn(); return () => undefined; }
    signedInListeners.add(fn);
    return () => { signedInListeners.delete(fn); };
  },

  /** Fire-and-forget warm-up. Failure is silent: the tap will simply retry. */
  warm(): void {
    void this.ensureAuth();
  },

  /**
   * A visitor Pi already signed in HERE on this device (lib/pi/counted-once):
   * announce the visit so ArrivalReport still reports it and a Round 3 mission
   * ticks — WITHOUT a handshake and without marking this page authenticated, so
   * a Pay tap still authenticates first, as Pi requires before createPayment.
   */
  announceCountedVisit(): void {
    announceSignedIn();
  },

  /**
   * Record a session established elsewhere (login authenticates with the same
   * scopes). Without this the first Pay tap ran a second, redundant handshake.
   */
  markAuthenticated(): void {
    authenticated = true;
    announceSignedIn(); // the login in this app authenticated with Pi
  },

  reset(): void {
    authenticated = false;
    signedInHere  = false;
    inFlight      = null;
    piAccessToken = null;
    generation++;
  },
};
