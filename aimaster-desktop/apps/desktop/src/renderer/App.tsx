import React, { useEffect, useRef, useState } from 'react';
import { useAppStore } from './stores/appStore.js';
// License gate re-enabled (v3.6 — commercial release).
import LicenseModal from './components/LicenseModal.js';
import { useLicenseStore } from './stores/licenseStore.js';
import HomePage     from './pages/HomePage.js';
import GuidedHome from './components/guided/GuidedHome.js';
import { isGuidedFlowEnabled } from './audio/guided-flow-flag.js';
import { useIsMobile } from './hooks/useIsMobile.js';
import AccountAuthModal from './components/auth/AccountAuthModal.js';
import { useAuthStore } from './stores/authStore.js';
import { useEntitlementStore } from './stores/entitlementStore.js';
import { useDeviceStore } from './stores/deviceStore.js';
import { isAccountAuthEnabled, isEntitlementGateEnabled } from './audio/account-auth-flag.js';
import { entitlementGateDecision } from './audio/entitlement-gate.js';
import MasteringPage from './pages/MasteringPage.js';
import ResultPage   from './pages/ResultPage.js';
import TweakPage    from './pages/TweakPage.js';
import StudioPage   from './pages/StudioPage.js';
import QCPage       from './pages/QCPage.js';
import DawPage      from './pages/DawPage.js';
import SettingsPage from './pages/SettingsPage.js';
import { useAppStore as useAppStoreNotification } from './stores/appStore.js';
import { useAudioStore, MAX_QUEUE_SIZE } from './stores/audioStore.js';
import { UpdateToast } from './components/UpdateToast.js';
import TextPromptDialog from './components/TextPromptDialog.js';
import ConfirmDialog from './components/ConfirmDialog.js';
import { LAYER } from './theme/layers.js';
import { useDawShortcuts } from './shortcuts/useDawShortcuts.js';
import DawWorkspaceChrome, { useBottomZoneHeight } from './components/daw/DawWorkspaceChrome.js';
import { isEmptyPlan, planDrop } from './daw/model/drop-target.js';
import { describeImport, importIntoSession } from './daw/edit/session-import.js';
import { fileNameOf } from './daw/io/interchange.js';
import { useDawStore } from './stores/dawStore.js';
import { useMidiEditorStore } from './stores/midiEditorStore.js';

// Dev-only: analyzer streaming smoke route — only on ?dev=analyzer-stream URL.
// Named export → wrap in a default-export shim for React.lazy.
const DevAnalyzerStreamPage = React.lazy(() =>
  import('./pages/DevAnalyzerStreamPage.js').then((m) => ({ default: m.DevAnalyzerStreamPage }))
);

// ── Creator watermark ─────────────────────────────────────────────────────────
//
// Branding for the mastering screens.  The DAW owns its bottom-left corner —
// the mixer's nameplates and the arrangement's scrollbar live there — so this
// steps aside for both the DAW page and the docked bottom zone, which is
// fixed to the bottom of EVERY page once it is toggled on.

function Watermark() {
  const page = useAppStoreNotification((s) => s.currentPage);
  const bottomZone = useBottomZoneHeight();
  if (page === 'daw' || bottomZone > 0) return null;
  return (
    <div className="fixed bottom-3 left-4 pointer-events-none select-none"
         style={{ zIndex: LAYER.watermark }}>
      <span className="text-[10px] font-mono text-zinc-700 tracking-widest uppercase">
        루베르
      </span>
    </div>
  );
}

// ── Toast notification ────────────────────────────────────────────────────────

function Toast() {
  const notif = useAppStoreNotification((s) => s.notification);
  if (!notif) return null;

  const colors: Record<string, string> = {
    info:    'bg-zinc-800  border-zinc-700   text-zinc-200',
    success: 'bg-zinc-800  border-emerald-700/50 text-emerald-300',
    warning: 'bg-zinc-800  border-amber-700/50   text-amber-300',
    error:   'bg-zinc-800  border-red-700/50     text-red-300',
  };

  // One line reads as one line; several read as a list, and a list that is
  // centred is harder to scan than one that is not.  The truncation moves
  // onto each line, because it is each line that can be too long — it was on
  // the box, which with several lines inside would have cut the box instead.
  const many = notif.lines.length > 1 || notif.hidden > 0;

  return (
    // Keyed by the message's own id so a replacement re-plays the entrance
    // rather than silently swapping the text under the reader.
    <div key={notif.id} style={{ zIndex: LAYER.notification }}
         className={`fixed animate-in-fast border
                     bottom-4 left-4 right-4 px-4 py-3 rounded-xl shadow-lg
                     text-[15px] overflow-hidden ${many ? 'text-left space-y-0.5' : 'text-center'}
                     sm:bottom-5 sm:left-1/2 sm:right-auto sm:-translate-x-1/2
                     sm:px-4 sm:py-2.5 sm:shadow-xl sm:text-sm sm:text-left
                     ${colors[notif.type] ?? colors.info}`}>
      {notif.lines.map((line) => (
        <div key={line} className="whitespace-nowrap overflow-hidden text-ellipsis">{line}</div>
      ))}
      {notif.hidden > 0 && (
        <div className="whitespace-nowrap opacity-70">… 그리고 {notif.hidden}가지 더</div>
      )}
    </div>
  );
}

// ── "그 버튼에는 키가 있습니다" ──────────────────────────────────────────────

/**
 * The key of the command that was just clicked.
 *
 * Above the message, not inside it.  The notifier has one slot and the command
 * needs it to say what happened; a hint that took that slot would cut the
 * message short, which is a defect this app already measured once at 0.2 s
 * against 3.5 s.  So this is its own small surface, it never blocks a click,
 * and it stops after three showings per command (chord-hints.ts).
 */
function ChordHint() {
  const hint = useAppStoreNotification((s) => s.chordHint);
  if (!hint) return null;

  return (
    <div key={hint.id} style={{ zIndex: LAYER.notification }}
         className="fixed animate-in-fast pointer-events-none
                    bottom-20 left-1/2 -translate-x-1/2
                    flex items-center gap-2 px-3 py-1.5 rounded-lg
                    border border-zinc-700 bg-zinc-900/95 shadow-lg">
      <span className="text-[11px] text-zinc-500">{hint.label}</span>
      <span className="font-mono text-[11px] px-1.5 py-0.5 rounded
                       border border-emerald-700/60 bg-emerald-600/15 text-emerald-300">
        {hint.chord}
      </span>
      <span className="text-[10px] text-zinc-600">다음엔 이 키로</span>
    </div>
  );
}

// ── 시연 모드: 방금 누른 것을 교실 뒤까지 ──────────────────────────────────

/**
 * The command the instructor just ran, large.
 *
 * Near the TOP, because the message slot is at the bottom and a demonstration
 * needs both at once: the key that was pressed up here, what it did down
 * there.  It never takes a click — a chip over the arrangement that swallowed
 * a mouse press would be a defect in the middle of a lesson.
 *
 * Off unless the instructor turned it on; see demo-mode.ts.
 */
function DemoKeyCast() {
  const cast = useAppStoreNotification((s) => s.demoCast);
  if (!cast) return null;

  return (
    <div key={cast.id} style={{ zIndex: LAYER.notification }}
         className="fixed animate-in-fast pointer-events-none select-none
                    top-16 left-1/2 -translate-x-1/2
                    flex items-center gap-3 px-4 py-2.5 rounded-xl
                    border border-zinc-700 bg-zinc-900/95 shadow-2xl">
      {cast.chord !== null ? (
        <span className="font-mono text-[22px] leading-none tracking-wide text-emerald-300">
          {cast.chord}
        </span>
      ) : (
        <span className="text-[13px] leading-none text-zinc-500">클릭</span>
      )}
      <span className="text-[13px] text-zinc-300">{cast.label}</span>
    </div>
  );
}

// ── Preload 미노출 시 fallback UI ────────────────────────────────────────────
// Python / IPC 없어도 앱 제목·업로드 영역·스타일 선택·실행 버튼이 표시됩니다.

function NoApiUI() {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'center', height: '100vh',
      background: '#13131A', color: '#e4e4e7',
      fontFamily: 'ui-sans-serif, system-ui, sans-serif',
      gap: '1.5rem', padding: '2rem',
    }}>
      {/* 앱 제목 */}
      <p style={{ fontSize: '11px', letterSpacing: '0.18em', textTransform: 'uppercase', color: '#52525b' }}>
        AIMASTER
      </p>

      {/* 파일 업로드 영역 */}
      <div style={{
        width: '100%', maxWidth: '28rem', height: '180px',
        border: '2px dashed #3f3f46', borderRadius: '1rem',
        display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center', gap: '0.75rem',
      }}>
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none"
          stroke="#52525b" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 16V4M8 8l4-4 4 4" />
          <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </svg>
        <span style={{ color: '#71717a', fontSize: '0.875rem' }}>오디오 파일 업로드</span>
        <span style={{ color: '#52525b', fontSize: '0.75rem' }}>WAV · FLAC · AIFF · MP3</span>
      </div>

      {/* 스타일 선택 UI */}
      <div style={{ display: 'flex', gap: '0.5rem' }}>
        {['Balanced', 'Warm', 'Bright', 'Punch'].map((s) => (
          <div key={s} style={{
            padding: '0.4rem 0.9rem', background: '#18181b',
            border: '1px solid #3f3f46', borderRadius: '0.5rem',
            fontSize: '0.8rem', color: '#52525b',
          }}>
            {s}
          </div>
        ))}
      </div>

      {/* 실행 버튼 */}
      <button disabled style={{
        padding: '0.6rem 2rem', background: 'rgba(99,102,241,0.2)',
        color: '#818cf8', border: '1px solid rgba(99,102,241,0.3)',
        borderRadius: '0.5rem', fontSize: '0.875rem',
        fontWeight: 600, cursor: 'not-allowed',
      }}>
        마스터링 시작
      </button>

      {/* 경고 */}
      <div style={{
        background: 'rgba(120,53,15,0.2)', border: '1px solid rgba(180,83,9,0.4)',
        borderRadius: '0.75rem', padding: '0.75rem 1.25rem',
        maxWidth: '28rem', width: '100%', textAlign: 'center',
      }}>
        <p style={{ color: '#fbbf24', fontSize: '0.8rem', fontWeight: 600 }}>
          Electron preload 미노출 (window.electronAPI undefined)
        </p>
        <p style={{ color: '#92400e', fontSize: '0.72rem', marginTop: '0.3rem' }}>
          DevTools(Ctrl+Shift+I) → Console 탭에서 오류를 확인하세요.
        </p>
      </div>
    </div>
  );
}

// ── Global file drag overlay ──────────────────────────────────────────────────
// Electron issue: when dragging files from an external app (Finder/Explorer),
// the drag enters via the TopBar which has -webkit-app-region: drag.  That CSS
// property intercepts native drag events before they reach react-dropzone.
// Solution: listen at the document level and show a full-screen overlay
// (z-index > TopBar, -webkit-app-region: no-drag) that captures the drop.

function isAudioDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types).includes('Files');
}

function GlobalDropOverlay() {
  const [active, setActive] = useState(false);
  const counter = useRef(0);
  const addFilesToQueue = useAudioStore((s) => s.addFilesToQueue);
  const setPage         = useAppStore((s) => s.setPage);
  const notify          = useAppStore((s) => s.notify);
  // The overlay tells you where the files are about to land, so a drop is
  // never a surprise trip back to the home screen.
  const page            = useAppStore((s) => s.currentPage);
  const inDaw           = page === 'daw';

  useEffect(() => {
    const onEnter = (e: DragEvent) => {
      if (!isAudioDrag(e.dataTransfer)) return;
      counter.current += 1;
      setActive(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!isAudioDrag(e.dataTransfer)) return;
      counter.current -= 1;
      if (counter.current <= 0) { counter.current = 0; setActive(false); }
    };
    const onDragOver = (e: DragEvent) => { if (isAudioDrag(e.dataTransfer)) e.preventDefault(); };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      counter.current = 0;
      setActive(false);

      const paths = Array.from(e.dataTransfer?.files ?? [])
        .map((f) => (f as File & { path?: string }).path ?? '')
        .filter(Boolean);

      const state = useAppStore.getState();
      const slots = MAX_QUEUE_SIZE - useAudioStore.getState().queue.length;
      const plan = planDrop(paths, state.currentPage, slots);

      if (isEmptyPlan(plan)) {
        if (paths.length > 0) {
          state.notify(
            plan.destination === 'daw'
              ? '오디오나 MIDI 파일이 아닙니다'
              : '오디오 파일이 아니거나 대기열이 가득 찼습니다',
            'warning',
          );
        }
        return;
      }

      // In the DAW the files become tracks in the session you are already in.
      // Sending you back to the home screen to re-enter the DAW was the single
      // most disruptive thing the app did.
      if (plan.destination === 'daw') {
        void importIntoSession(plan.audio, plan.midi, useDawStore.getState().playheadSec)
          .then((report) => {
            state.notify(describeImport(report), report.failed.length ? 'warning' : 'success');
            // The names, not only the count.  The report has carried them
            // all along and the summary could only fit a number; a toast
            // now holds the lines a turn raises, so saying WHICH file is
            // free — and "1개 실패" about a drop of thirty is a question,
            // not an answer.
            for (const name of report.failed) state.notify(name, 'warning');
            if (report.firstMidiPart) {
              useMidiEditorStore.getState().openPart(report.firstMidiPart);
              useDawStore.getState().setWindow('midi');
            }
          })
          .catch((err: unknown) => {
            state.notify(`가져오기 실패: ${(err as Error).message}`, 'error');
          });
        return;
      }

      addFilesToQueue(plan.audio);
      setPage('home');
      if (plan.ignored.length > 0) {
        state.notify(`${plan.ignored.length}개 파일은 건너뛰었습니다`, 'warning');
        // Same again: `ignored` is a list of paths and the line above spent
        // it on a number.  The toast caps and counts the overflow itself.
        for (const path of plan.ignored) state.notify(fileNameOf(path), 'warning');
      }
    };

    document.addEventListener('dragenter', onEnter);
    document.addEventListener('dragleave', onLeave);
    document.addEventListener('dragover',  onDragOver);
    document.addEventListener('drop',      onDrop);
    return () => {
      document.removeEventListener('dragenter', onEnter);
      document.removeEventListener('dragleave', onLeave);
      document.removeEventListener('dragover',  onDragOver);
      document.removeEventListener('drop',      onDrop);
    };
  }, [addFilesToQueue, setPage, notify]);

  if (!active) return null;

  return (
    <div
      className="fixed inset-0 flex flex-col items-center justify-center gap-3
                 bg-zinc-900/90 backdrop-blur-sm pointer-events-none"
      style={{ zIndex: LAYER.drop, WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <svg className="w-12 h-12 text-zinc-300" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
        <path d="M2 12h2M20 12h2M6 8v8M18 8v8M10 5v14M14 5v14" />
      </svg>
      <p className="text-base font-medium text-zinc-200">
        {inDaw ? '세션에 트랙으로 추가합니다' : '파일을 놓으세요'}
      </p>
      <p className="text-xs text-zinc-500">
        {inDaw ? 'WAV · FLAC · AIFF · MP3 · M4A · MID' : 'WAV · FLAC · AIFF · MP3 · M4A'}
      </p>
    </div>
  );
}

// ── Account auth trigger (Phase A, flag-gated) ────────────────────────────────
// Small fixed entry point to open the account modal.  Rendered only when the
// account-auth flag is ON, so it never appears in the shipping (flag-OFF) app.
function AccountButton() {
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const setModalOpen = useAuthStore((s) => s.setModalOpen);
  const name = user?.email ? user.email.split('@')[0] : '계정';
  return (
    <button
      onClick={() => setModalOpen(true)}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      className="fixed top-2.5 right-4 z-40 text-[12px] px-3 py-1.5 rounded-lg
                 bg-zinc-900/70 border border-zinc-700 text-zinc-300 hover:text-zinc-100"
    >
      {status === 'signed-in' ? `● ${name}` : '로그인'}
    </button>
  );
}

// ── App ───────────────────────────────────────────────────────────────────────

export default function App() {
  // preload 가용성 확인 — 없으면 즉시 fallback UI
  const hasAPI = Boolean(window.electronAPI);

  useEffect(() => {
    // eslint-disable-next-line no-console
    console.log('[App] mounted. window.electronAPI available:', hasAPI);
    if (!hasAPI) {
      // eslint-disable-next-line no-console
      console.warn('[App] electronAPI is undefined. Preload did not run. Check: 1) dist-electron/preload/index.js 존재 여부 2) CSP 3) sandbox 설정');
    }
  }, [hasAPI]);

  if (!hasAPI) return <NoApiUI />;

  return <AppInner />;
}

function AppInner() {
  const page = useAppStore((s) => s.currentPage);
  const setPage = useAppStore((s) => s.setPage);
  const selectedFile = useAudioStore((s) => s.selectedFile);
  const masteringResult = useAudioStore((s) => s.masteringResult);
  const loadLicense = useLicenseStore((s) => s.load);
  // Mobile width (<640px) = Guided Flow only (no Pro controls / TweakPage).
  const isMobile = useIsMobile();

  // DAW keyboard layer (Cubase-style shortcuts) — one global listener.
  // Harmless on mobile (no hardware keyboard), but its chrome is desktop-only.
  useDawShortcuts();
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.log('[AppInner] mounted — page:', useAppStore.getState().currentPage);
    // Load license state on startup (main process also re-validates online).
    void loadLicense();
  }, [loadLicense]);

  // Phase A — account auth (flag-gated).  Restores any persisted session;
  // does NOT affect license/export/payment decisions.
  const accountAuth = isAccountAuthEnabled();
  useEffect(() => {
    if (accountAuth) void useAuthStore.getState().init();
  }, [accountAuth]);

  // Phase B — fetch the account entitlement on sign-in (query/cache only).
  // Clears on sign-out.
  const authStatus = useAuthStore((s) => s.status);
  useEffect(() => {
    if (!accountAuth) return;
    if (authStatus === 'signed-in') {
      useEntitlementStore.getState().loadCache();
      void useEntitlementStore.getState().refresh();
      void useDeviceStore.getState().registerCurrent();   // Phase D2
    } else if (authStatus === 'signed-out') {
      useEntitlementStore.getState().clear();
      useDeviceStore.getState().clear();
    }
  }, [accountAuth, authStatus]);

  // Phase C — push the (additive) entitlement gate decision to the main
  // process.  Only true when BOTH flags are ON AND the plan is active pro;
  // fetch failure / no session / non-pro → false → license-only fallback.
  // When account auth is OFF we never touch the bridge → main stays default
  // false → export gate is exactly license-only.
  const entitlement = useEntitlementStore((s) => s.entitlement);
  const entStatus = useEntitlementStore((s) => s.status);
  const deviceAllowed = useDeviceStore((s) => s.deviceAllowed);   // Phase D2
  useEffect(() => {
    // The rule itself is `entitlement-gate.ts` — a function, so it can be
    // tested without mounting React.  It used to be written out here, which
    // is why nothing tested the one decision that says who may export.
    const d = entitlementGateDecision({
      accountAuth,
      gateOn: isEntitlementGateEnabled(),
      authStatus,
      entStatus,
      entitlement,
      now: Date.now(),
    });
    // `push: false` means account auth is off: main keeps its default and the
    // export gate stays exactly license-only.  Not the same as paid: false.
    if (!d.push) return;
    // Gate value = paid (entitlementPaid) && deviceAllowed (folded in main).
    void window.electronAPI?.invoke('entitlement:set',
      { paid: d.paid, deviceAllowed, plan: d.plan, status: d.status });
  }, [accountAuth, authStatus, entStatus, entitlement, deviceAllowed]);

  // Defensive redirects — bounce to home when a page is reached without
  // the data it requires.  Runs synchronously after every render so the
  // bad route never actually displays.
  useEffect(() => {
    if (page === 'result' && !(selectedFile && masteringResult?.outputPath)) {
      // eslint-disable-next-line no-console
      console.warn('[AppInner] page=result with no result data — redirecting to home');
      setPage('home');
    }
    if (page === 'tweak' && !selectedFile) {
      // eslint-disable-next-line no-console
      console.warn('[AppInner] page=tweak with no selectedFile — redirecting to home');
      setPage('home');
    }
    // Mobile policy: never enter the Pro fine-tuning pages.  Bounce tweak
    // and the Studio rack to the result (if a master exists) or home.
    if (isMobile && (page === 'tweak' || page === 'studio')) {
      setPage(selectedFile && masteringResult?.outputPath ? 'result' : 'home');
    }
  }, [page, selectedFile, masteringResult, setPage, isMobile]);

  // Dev-only: route via URL query so the analyzer-stream smoke page can
  // be reached without touching the appStore page enum.  Production
  // navigation never lands here.
  const isDevRoute =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('dev') === 'analyzer-stream';

  // result: requires a completed mastering session (selectedFile + outputPath).
  // ProductPage / ProductPageErrorBoundary / isProductLayoutEnabled used to
  // gate this slot but were retired when ResultPage became the canonical
  // result screen — see the WASM panic recovery in the redesign branch.
  // Guided "three picks" flow (T6) — gated by a flag (default OFF).  When OFF
  // the legacy HomePage stays the route exactly as before (one-switch rollback).
  // Mobile width forces the Guided flow regardless of the desktop flag.
  const homeEl = (isMobile || isGuidedFlowEnabled()) ? <GuidedHome /> : <HomePage />;

  const hasResultData = Boolean(selectedFile && masteringResult?.outputPath);
  const resultSlot = hasResultData ? <ResultPage /> : homeEl;

  // tweak: source-only preview — selectedFile required, masteringResult NOT required.
  // TweakPage is a dedicated lightweight component; it never loads the heavy
  // ProductPage audio graph so it can't crash on null masteringResult.
  // On mobile the Pro fine-tuning page is never shown (guard above redirects).
  const tweakSlot = isMobile ? homeEl : (Boolean(selectedFile) ? <TweakPage /> : homeEl);

  // studio: the full module rack.  Unlike tweak it does NOT require a file —
  // the rack is a chain editor, and building a chain before picking a track
  // is a normal way to work.  Mobile never reaches it (guard above).
  const studioSlot = isMobile ? homeEl : <StudioPage />;

  const pages: Record<string, React.ReactNode> = {
    home:      homeEl,
    mastering: <MasteringPage />,
    result:    resultSlot,
    tweak:     tweakSlot,
    studio:    studioSlot,
    qc:        <QCPage />,
    // Pro Tools-shaped multitrack workspace (Edit + Mix windows).
    daw:       isMobile ? homeEl : <DawPage />,
    settings:  <SettingsPage />,
  };

  return (
    <div className="h-screen flex flex-col overflow-hidden">
      {isDevRoute
        ? <React.Suspense fallback={null}><DevAnalyzerStreamPage /></React.Suspense>
        : (pages[page] ?? <HomePage />)
      }

      {/* Creator watermark — bottom-left, but only where that corner is free.
          It is `pointer-events-none`, so it never blocked a click and the
          hit-test sweep never saw it; what it did was print itself ON TOP of
          whatever the DAW had there.  Measured: over the mixer's first channel
          name 'Audio 1' and its +0.0 gain readout, and over the arrangement's
          bottom scroll row.  Text on text. */}
      <Watermark />

      {/* License activation modal (v3.6 — commercial release). */}
      <LicenseModal />

      {/* Phase A — account auth UI (flag-gated, default OFF).  Additive only:
          no effect on the license/export/payment flow. */}
      {accountAuth && <AccountButton />}
      {accountAuth && <AccountAuthModal />}

      {/* Toast notifications */}
      <Toast />
      <ChordHint />
      <DemoKeyCast />
      {/* Electron has no window.prompt — see ui/text-prompt.ts. */}
      <TextPromptDialog />
      <ConfirmDialog />

      {/* Multitrack workspace entry point (desktop only). */}

      {/* DAW workspace chrome — transport / mix console / inspector /
          MediaBay / shortcut help.  Desktop only; all parts are keyboard
          toggled (F2, F3, Alt+I, F5, ?). */}
      {!isMobile && <DawWorkspaceChrome />}

      {/* v3.4.3 — auto-update bottom-right card */}
      <UpdateToast />

      {/* Global drag overlay — captures drops from external apps (Finder/Explorer)
          even when TopBar has -webkit-app-region: drag */}
      <GlobalDropOverlay />
    </div>
  );
}
