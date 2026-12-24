import { useEffect } from "react";

// At most one record editor is open at a time; it reports here so navigation can ask before discarding.
let unsaved: string | null = null;

export function setUnsavedChanges(description: string | null) {
  unsaved = description;
}

/** True when it is safe to leave: nothing is unsaved, or the person chose to discard it. */
export function confirmDiscardUnsaved(): boolean {
  if (!unsaved) return true;
  if (!window.confirm(`Discard unsaved changes for ${unsaved}?`)) return false;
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
