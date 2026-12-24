import { useEffect } from "react";

// At most one record editor is open at a time; it reports here so navigation can ask before discarding.
let unsaved: string | null = null;
let discard: (() => void) | undefined;

// Back button: a popstate cannot be cancelled. While there is a draft, a second history entry for the same page
// sits on top of the real one, so the first Back press stays on this page and can ask before going further.
const BASE = "pbcGuardBase";
const GUARD = "pbcGuard";
let onGuardEntry = typeof window !== "undefined" && Boolean(window.history.state?.[GUARD]);

function addGuardEntry() {
  const { [BASE]: _base, [GUARD]: guarded, ...state } = window.history.state ?? {};
  onGuardEntry = true;
  if (guarded) return;
  window.history.replaceState({ ...state, [BASE]: true }, "");
  window.history.pushState({ ...state, [GUARD]: true }, "");
}

const ask = () => window.confirm(`Discard unsaved changes for ${unsaved}?`);

function handlePopState(event: PopStateEvent) {
  const wentBack = onGuardEntry && Boolean(event.state?.[BASE]);
  onGuardEntry = Boolean(event.state?.[GUARD]);
  if (!wentBack) return;
  if (unsaved) {
    if (!ask()) return addGuardEntry();
    unsaved = null;
    discard?.();
  }
  // Nothing left to protect: finish the Back the person asked for.
  window.history.back();
}

if (typeof window !== "undefined") window.addEventListener("popstate", handlePopState);

export function setUnsavedChanges(description: string | null, onDiscard?: () => void) {
  unsaved = description;
  discard = onDiscard;
  if (description) addGuardEntry();
}

/** True when it is safe to leave: nothing is unsaved, or the person chose to discard it. */
export function confirmDiscardUnsaved(): boolean {
  if (!unsaved) return true;
  if (!ask()) return false;
  unsaved = null;
  return true;
}

export function useWarnBeforeUnload() {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!unsaved) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
}
