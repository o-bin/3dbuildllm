import './styles.css';
import { DslError } from './dsl/errors';
import { interpret } from './dsl/interpreter';
import { LLM_PROMPT } from './llmPrompt';
import { PRESETS } from './presets';
import { Viewport } from './viewport/scene';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

function main(): void {
  const canvas = $<HTMLCanvasElement>('canvas');
  const code = $<HTMLTextAreaElement>('code');
  const gutter = $<HTMLDivElement>('gutter');
  const diagnostics = $<HTMLDivElement>('diagnostics');
  const status = $<HTMLDivElement>('status');
  const hud = $<HTMLDivElement>('hud');
  const presetSel = $<HTMLSelectElement>('preset');
  const wireBtn = $<HTMLButtonElement>('wireframe');
  const gridBtn = $<HTMLButtonElement>('grid');
  const resetBtn = $<HTMLButtonElement>('reset');
  const exportBtn = $<HTMLButtonElement>('export');
  const copyBtn = $<HTMLButtonElement>('copy-prompt');
  const liveSyncBtn = $<HTMLButtonElement>('live-sync');

  const viewport = new Viewport(canvas);

  // populate presets
  for (const p of PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.name; opt.textContent = p.name; presetSel.appendChild(opt);
  }
  presetSel.addEventListener('change', () => {
    const preset = PRESETS.find((p) => p.name === presetSel.value);
    if (preset) { code.value = preset.code; updateGutter(); schedule(); }
    presetSel.value = '';
  });

  // ---- editor gutter + scroll sync ----
  function updateGutter(): void {
    const lines = code.value.split('\n').length;
    let out = '';
    for (let i = 1; i <= lines; i++) out += `${i}\n`;
    gutter.textContent = out;
    gutter.scrollTop = code.scrollTop;
  }
  code.addEventListener('input', () => { updateGutter(); schedule(); });
  code.addEventListener('scroll', () => { gutter.scrollTop = code.scrollTop; });
  code.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = code.selectionStart; const en = code.selectionEnd;
      code.value = code.value.slice(0, s) + '  ' + code.value.slice(en);
      code.selectionStart = code.selectionEnd = s + 2;
      updateGutter(); schedule();
    }
  });

  // ---- live update with debounce ~150ms + serialized rebuilds ----
  let timer: number | undefined;
  let rebuildChain: Promise<void> = Promise.resolve();

  function requestRebuild(): Promise<void> {
    const run = rebuildChain.then(update, update); // never overlap rebuilds; later calls queue
    rebuildChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function schedule(): void {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(() => { timer = undefined; void requestRebuild(); }, 150);
  }

  let lastValid = true;
  function update(): void {
    try {
      const result = interpret(code.value);
      // B3D v3: contracts are NON-DESTRUCTIVE — render scene normally, never throw/wipe.
      const stats = viewport.rebuild(result.nodes);
      hud.textContent = `verts ${stats.verts} · tris ${stats.tris}`;
      hideError();
      status.classList.remove('error');
      status.classList.remove('contract-warn');
      const passed = result.contracts.filter((c) => c.passed).length;
      const failed = result.contracts.length - passed;
      if (failed > 0) {
        // non-blocking contract/warning banner in the status bar
        const first = result.contracts.find((c) => !c.passed);
        status.classList.add('contract-warn');
        status.textContent = `ok · ${stats.tris} tris · B3D · contracts ${passed} passed, ${failed} failed · ${first ? `L${first.line} ${first.kind}: ${first.message}` : ''}`;
        showContractBanner(result.contracts.filter((c) => !c.passed));
      } else {
        status.textContent = result.contracts.length > 0
          ? `ok · ${stats.tris} tris · B3D · contracts ${passed} passed`
          : `ok · ${stats.tris} tris · B3D`;
        hideContractBanner();
      }
      lastValid = true;
    } catch (err) {
      lastValid = false;
      if (err instanceof DslError) {
        showError(`${err.toString()}`);
        status.classList.add('error');
        status.textContent = `error · keeping last valid scene · L${err.line}`;
      } else {
        showError(`error: ${(err as Error).message}`);
        status.classList.add('error');
        status.textContent = `error · keeping last valid scene`;
      }
    }
  }
  void lastValid;

  function showError(msg: string): void { diagnostics.textContent = msg; diagnostics.classList.remove('hidden'); }
  function hideError(): void { diagnostics.classList.add('hidden'); diagnostics.textContent = ''; }

  // ---- B3D v3 non-blocking contract banner ----
  const contractBanner = document.createElement('div');
  contractBanner.id = 'contract-banner';
  contractBanner.className = 'hidden';
  diagnostics.parentElement?.insertBefore(contractBanner, diagnostics.nextSibling);
  function showContractBanner(failedContracts: Array<{ kind: string; line: number; col: number; message: string }>): void {
    contractBanner.textContent = `${failedContracts.length} contract${failedContracts.length === 1 ? '' : 's'} failed:\n` +
      failedContracts.slice(0, 5).map((c) => `L${c.line}:${c.col} ${c.kind}: ${c.message}`).join('\n') +
      (failedContracts.length > 5 ? `\n… +${failedContracts.length - 5} more` : '');
    contractBanner.classList.remove('hidden');
  }
  function hideContractBanner(): void { contractBanner.classList.add('hidden'); contractBanner.textContent = ''; }

  // ---- toolbar ----
  wireBtn.addEventListener('click', () => { const on = !wireBtn.classList.contains('active'); wireBtn.classList.toggle('active', on); viewport.setWireframe(on); });
  let gridOn = true;
  gridBtn.classList.add('active');
  gridBtn.addEventListener('click', () => { gridOn = !gridOn; gridBtn.classList.toggle('active', gridOn); viewport.setGrid(gridOn); });
  resetBtn.addEventListener('click', () => viewport.resetCamera());
  exportBtn.addEventListener('click', () => { void viewport.exportGLB('model.glb'); });
  copyBtn.addEventListener('click', () => { void copyText(LLM_PROMPT, copyBtn); });

  // ---- B3D v2 Live Sync (src/scene.b3d): chained setTimeout, no overlap ----
  const LIVE_URL = '/src/scene.b3d';
  const LIVE_POLL_MS = 500;
  let liveSync = false;
  let lastLiveText = '';
  let liveSyncTimer: number | undefined;
  let liveSyncBusy = false;

  function clearLiveSyncTimer(): void {
    if (liveSyncTimer !== undefined) { window.clearTimeout(liveSyncTimer); liveSyncTimer = undefined; }
  }

  function scheduleLiveSync(): void {
    if (!liveSync) return;
    clearLiveSyncTimer();
    liveSyncTimer = window.setTimeout(() => { liveSyncTimer = undefined; void liveSyncTick(); }, LIVE_POLL_MS);
  }

  liveSyncBtn.addEventListener('click', () => {
    liveSync = !liveSync;
    liveSyncBtn.classList.toggle('active', liveSync);
    liveSyncBtn.textContent = liveSync ? 'Live Sync: on' : 'Live Sync (src/scene.b3d)';
    if (liveSync) { lastLiveText = ''; void liveSyncTick(); } // re-sync immediately
    else clearLiveSyncTimer();
  });

  async function liveSyncTick(): Promise<void> {
    if (!liveSync || liveSyncBusy) return;
    liveSyncBusy = true;
    try {
      const res = await fetch(LIVE_URL, { cache: 'no-store' });
      if (!res.ok) return;
      const text = await res.text();
      if (!liveSync || text === lastLiveText) return; // re-parse only when text changes
      lastLiveText = text;
      code.value = text;
      updateGutter();
      await requestRebuild();                        // previous fetch + rebuild finishes before next chained tick
    } catch { /* dev-server not serving file; ignore */ }
    finally {
      liveSyncBusy = false;
      scheduleLiveSync();                            // chained setTimeout, never setInterval overlap
    }
  }

  // ---- initial content ----
  code.value = PRESETS[0]!.code;
  updateGutter();
  void requestRebuild();
}

async function copyText(text: string, btn: HTMLButtonElement): Promise<void> {
  const original = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    document.body.removeChild(ta);
  }
  btn.textContent = 'Copied!';
  setTimeout(() => { btn.textContent = original; }, 1200);
}

main();
